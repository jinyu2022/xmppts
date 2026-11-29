import dns from 'node:dns/promises'; // 使用 promise 版本的 dns 模块
import type { SrvRecord } from 'node:dns'; // 导入 SrvRecord 类型
import logger from '@/log'; // 导入日志模块

const log = logger.getLogger('dns');
export interface EndpointInfo {
    host: string;
    port: number;
}

/**
 * 按 RFC 2782 的 Weight 选择算法生成 SRV 尝试顺序：
 * 先按 priority 升序分组；同一优先级内逐条执行规范的选择算法——
 * 零权重记录排在候选列表开头，取 [0, 总权重] 闭区间随机数，选中累计权重首个不小于随机数的记录；
 * 因此零权重只有很小的被选中概率，而非无条件优先。
 * 不修改原数组。
 */
function orderBySrvPriorityAndWeight(records: SrvRecord[]): SrvRecord[] {
    const ordered: SrvRecord[] = [];
    // 按 priority 分组（数字越小越优先）
    const byPriority = new Map<number, SrvRecord[]>();
    for (const record of records) {
        const group = byPriority.get(record.priority) ?? [];
        group.push(record);
        byPriority.set(record.priority, group);
    }
    const priorities = [...byPriority.keys()].sort((a, b) => a - b);
    for (const priority of priorities) {
        const group = byPriority.get(priority)!;
        while (group.length > 0) {
            // RFC 2782：零权重记录排在候选列表开头，其余保持原顺序
            const candidates = [
                ...group.filter(record => record.weight === 0),
                ...group.filter(record => record.weight > 0),
            ];
            let totalWeight = 0;
            const runningSums = candidates.map(record => (totalWeight += record.weight));
            // RFC 2782：取 [0, 总权重] 闭区间均匀随机整数；零权重记录累计和为 0，只有随机数为 0 时命中
            // 全零权重时总权重为 0，随机数恒为 0，算法退化为按候选顺序选择
            const random = Math.floor(Math.random() * (totalWeight + 1));
            // 末条累计和等于总权重，必然有一条不小于随机数
            const pick = runningSums.findIndex(sum => sum >= random);
            const [selected] = candidates.splice(pick, 1);
            group.splice(group.indexOf(selected), 1);
            ordered.push(selected);
        }
    }
    return ordered;
}

/**
 * 查询 SRV 记录并生成 RFC 2782 尝试顺序
 * @param hostname 完整的 SRV 主机名，如 `_xmpp-client._tcp.example.com`
 * @returns 按优先级和加权随机排列的端点列表，查询失败、未找到或仅有声明服务不可用（Target 为 `"."`）的记录时为空数组
 */
export async function resolveSrv(hostname: string): Promise<EndpointInfo[]> {
    log.debug(`Resolving SRV records: ${hostname}`);
    try {
        const resolver = new dns.Resolver({ timeout: 1000, tries: 2 });
        const records = await resolver.resolveSrv(hostname);
        // RFC 2782：Target 为 "." 表示服务明确不可用，不能作为连接目标；多条记录时忽略这些条目
        const usable = records.filter(record => record.name !== ".");
        if (records.length > 0 && usable.length === 0) {
            log.debug(`SRV 记录声明服务不可用: ${hostname}`);
            return [];
        }
        // 生成尝试顺序，然后转换为 EndpointInfo 数组
        return orderBySrvPriorityAndWeight(usable).map(record => ({
            host: record.name,
            port: record.port
        }));
    } catch (error) {
        log.warn(`SRV 查询失败: ${hostname}`, error);
        return [];
    }
}