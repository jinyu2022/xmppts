import type { Connection } from "@/connection";
import type { Message, Presence } from "@/stanza";
import type { Plugin } from "../types";
import { MUC, type JoinOptions, MUCStatusCode } from "./muc";
import { XMPPError } from "@/errors";
import { XEP0004 } from "../xep0004";
import { JID } from "@/JID";
import type { DataForm } from "../xep0004/form";
import type { XMPPElement } from "@/ltx/Element";
import type { MUCAffiliation, MUCRole, MUCUserPres, MUCUser, MUCItem } from "./typing";
import logger from "@/log";
const log = logger.getLogger("XEP0045");
/**
 * XEP-0045: Multi-User Chat
 * @see https://xmpp.org/extensions/xep-0045.html
 * @version 1.35.5 (2026-05-03)
 */
export class XEP0045 extends MUC implements Plugin {
    static readonly dependencies = ["XEP0030"] as const;
    private readonly connection: Connection;

    /** 存储已加入的房间信息，键是房间的jid */
    readonly rooms: Map<string,
        {
            /** 自己的昵称，undefined代表自己未加入 */
            selfNick?: string;
            /** 键是用户的roomjid */
            occupants: Map<string, MUCUser>;
            /** 加入时使用的房间密码（如有），供重入复用 */
            password?: string;
        }
    > = new Map();

    constructor(connection: Connection) {
        super();
        this.connection = connection;
    }

    onSessionBound(): void {
        // 新会话：服务端已不认为本端在房间内，本地房间表作废
        this.rooms.clear();
    }

    init() {
        this.connection.XEP0030!.addFeature(XEP0045.NS.BASE);

        this.connection.registerStanzaPlugin(
            XEP0045.NS.USER,
            XEP0045.parsePresUser
        );
        this.connection.registerEventPlugin("muc:join", {
            tagName: "presence",
            matcher: (pers: Presence) => {
                // 首次出现的住户（含本人、改新名）；已在 occupants 中的是状态更新（§7.7）
                return Boolean(
                    !pers.type &&
                    pers.muc?.item &&
                    !this.rooms.get(pers.from.bare)?.occupants.has(pers.from.full)
                );
            },
        });
        this.connection.registerEventPlugin("muc:leave", {
            tagName: "presence",
            matcher: (pers: Presence) => {
                // 已记录住户的 unavailable（含本人、改旧名、被踢/禁；§7.6/§7.14）
                return Boolean(
                    pers.type === "unavailable" &&
                    pers.muc?.item &&
                    this.rooms.get(pers.from.bare)?.occupants.has(pers.from.full)
                );
            },
        });
        this.connection.registerEventPlugin("muc:groupchat", {
            tagName: "message",
            matcher: (msg) => {
                return Boolean(msg.type === "groupchat" && msg.body);
            },
        });
        this.connection.registerEventPlugin("muc:subject", {
            tagName: "message",
            matcher: (msg) => {
                return Boolean(msg.type === "groupchat" && msg.subject != null && msg.body == null);
            },
        });
        this.connection.registerEventPlugin("muc:kick", {
            tagName: "presence",
            matcher: (pers) => {
                // 307 会广播给全房间，本人被踢时 statuses 还含 110（§8.2）
                return Boolean(
                    pers.type === "unavailable" &&
                    pers.muc?.item &&
                    pers.muc.statuses?.includes(MUCStatusCode.Kicked)
                );
            },
        });
        this.connection.registerEventPlugin("muc:ban", {
            tagName: "presence",
            matcher: (pers) => {
                // 301 会广播给全房间，本人被封禁时 statuses 还含 110（§9.1）
                return Boolean(
                    pers.type === "unavailable" &&
                    pers.muc?.item &&
                    pers.muc.statuses?.includes(MUCStatusCode.Banned)
                );
            },
        });
        this.connection.registerEventPlugin("muc:destroy", {
            tagName: "presence",
            matcher: (pers) => {
                const muc = pers.muc;
                return Boolean(muc && "destroy" in muc);
            },
        });
        this.connection.registerEventPlugin("muc:mediated-invite", {
            tagName: "message",
            matcher: (msg) => Boolean(msg.muc && "invites" in msg.muc),
        });
        this.connection.registerEventPlugin("muc:decline", {
            tagName: "message",
            matcher: (msg) => Boolean(msg.muc && "decline" in msg.muc),
        });
        this.connection.registerEventPlugin("muc:voice-request", {
            tagName: "message",
            matcher: (msg) => {
                // 审批表单只会发到已加入房间的 occupant；薛定谔房间不应触发
                if (!this.isJoined(msg.from.bare) || msg.type === "groupchat") return false;
                // XEP-0045 §8.6：审批表单为 type=form 且 FORM_TYPE 为 muc#request
                const formEl = msg.xml.getElementsByTagNameNS(XEP0004.NS, "x")[0];
                if (!formEl) return false;
                const form = XEP0004.parseFormEl(formEl).form;
                return (
                    form.type === "form" &&
                    form.fields.some(
                        (field) =>
                            field.var === "FORM_TYPE" &&
                            field.values[0] === "http://jabber.org/protocol/muc#request"
                    )
                );
            },
        });

        //维护房间状态
        this.connection.on("presence", (pres) => {
            if (!pres.muc?.item) return;
            // XMPP error presences 不代表房间状态变化，跳过
            if (pres.type === "error") return;

            const room = pres.from.bare;
            const userJid = pres.from.full;
            const user = {
                // item 可能携带昵称变更后的新昵称（§7.6）；住户标识始终以 presence 的
                // resource 为准，放在展开之后，避免 item 缺省 nick 时覆盖成 undefined
                ...pres.muc.item,
                nick: pres.from.resource!,
            };
            if (pres.type === "unavailable") {
                if (pres.muc.statuses?.includes(MUCStatusCode.SelfPresence)) {
                    // 昵称变更（含 303）：保留房间，仅移除旧昵称
                    if (pres.muc.statuses.includes(MUCStatusCode.NewNick)) {
                        this.rooms.get(room)?.occupants.delete(userJid);
                    } else {
                        // 真正离开，删除房间
                        this.rooms.delete(room);
                    }
                } else {
                    this.rooms.get(room)?.occupants.delete(userJid);
                    // 房间被销毁（§10.9）：连同房间条目一起清理
                    if ("destroy" in pres.muc) this.rooms.delete(room);
                }
            } else {
                // 确保房间存在（昵称变更后旧 nick 的 unavailable 已保留房间）
                if (!this.rooms.has(room)) {
                    // NOTE: 服务端异常时会出现薛定谔房间（自身不在房间中，却收到该房间的 presence）。
                    this.rooms.set(room, {
                        occupants: new Map(),
                    });
                }
                // 收到自身 available presence 时更新存储的昵称
                if (pres.muc.statuses?.includes(MUCStatusCode.SelfPresence)) {
                    this.rooms.get(room)!.selfNick = pres.from.resource!;
                }
                this.rooms.get(room)!.occupants.set(userJid, user);
            }
        });
    }

    /** 归一化房间 JID（bare 键）并判断是否已加入 */
    private isJoined(room: string | JID): boolean {
        const roomJid = typeof room === "string" ? new JID(room) : room;
        // 必须检查 selfNick 是否存在，避免薛定谔的房间（自身不在房间中，但仍有 occupants）
        return Boolean(this.rooms.get(roomJid.bare)?.selfNick);
    }

    /**
     * 加入MUC
     * @param room 要加入的房间
     * @param nick 昵称
     * @param options 加入选项，全部可选
     *   - maxchars 最大字符数
     *   - maxstanzas 最大消息数
     *   - seconds 最大秒数
     *   - since 从某个时间开始
     *   - password 房间密码
     * @param timeout 两个pre节之间的超时时间，默认为5分钟
     * @returns 加入房间的响应节
     */
    join(
        room: string | JID,
        nick: string,
        options?: JoinOptions,
        timeout = 300_000
    ) {
        room = typeof room === "string" ? new JID(room) : room;
        const pres = XEP0045.createJoinPres(room, nick, options);
        /**
         * @see https://xmpp.org/extensions/xep-0045.html#enter-pres
         * 加入成功后，服务端会返回其他居住者的presence，自己的presence会在其他居住者的presence发送完成后才返回
         * 自己的响应presence的id和加入请求的presence的id可能是一样的（不保证）
         * 自己的响应presence的status code中会包含110，表示self-presence
         * 加入房间的presence的type为null，错误时为error
         * 收到自己的presence代表加入房间成功，收到其他居住者的presence代表其他居住者已知晓自己加入了房间
         */

        // 不使用 sendAsync，因为 presence 的 id 回显不保证
        // 根据 XEP-0045 §7.2.2，成功标志是收到 status code 110 的 self-presence
        return new Promise<XMPPElement>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout>;

            const resetTimer = () => {
                clearTimeout(timer);
                timer = setTimeout(() => {
                    cleanup();
                    this.rooms.delete(room.bare);
                    reject(new DOMException("加入房间超时：收到首个 presence 后未能在超时时间内收到 self-presence", "TimeoutError"));
                }, timeout);
                timer.unref?.();
            };

            const handler = (presence: Presence) => {
                if (presence.from.bare !== room.bare) return;

                // 错误响应
                if (presence.type === "error") {
                    cleanup();
                    this.rooms.delete(room.bare);
                    reject(new XMPPError(presence.xml, "加入房间失败"));
                    return;
                }
                // 避免出现其他用户加入先触发，房间不存在的情况
                // init() 中注册的全局 presence 处理器会通过 rooms.get(room) 添加用户
                if (!this.rooms.has(presence.from.bare)) {
                    this.rooms.set(presence.from.bare, {
                        selfNick: undefined,
                        occupants: new Map(),
                    });
                }

                log.debug(`收到房间用户 ${presence.from.full} 的presence`);

                // 后续每个 presence 都重置超时
                resetTimer();

                // self-presence：110 只表示这是自己的 presence，加入成功必须是 available（§7.2.2）
                const statuses = presence.muc?.statuses;
                if (statuses?.includes(MUCStatusCode.SelfPresence)) {
                    if (presence.type === "unavailable") {
                        // §7.6 改名：旧昵称的 unavailable + 303 也带 110，紧随其后才是新昵称的
                        // available self-presence；此时房间仍在，继续等待
                        if (statuses.includes(MUCStatusCode.NewNick)) return;
                        // 失败清除已加入的房间条目，避免后续操作误认为已加入
                        this.rooms.delete(room.bare);
                        cleanup();
                        // 其余 unavailable + 110 表示自己已不在房间：
                        // §7.14 离开 / §8.2 被踢 / §11.1 服务端错误移除 / §11.2 服务关闭
                        reject(
                            new XMPPError(
                                presence.xml,
                                `加入房间失败：收到 unavailable self-presence（${statuses.join(",")}）`
                            )
                        );
                        return;
                    }
                    cleanup();
                    log.debug("加入房间成功");
                    // 仅加入成功才记录密码供重入复用（房间条目已由上方保证存在）
                    if (options?.password) this.rooms.get(room.bare)!.password = options.password;
                    resolve(presence.xml);
                }
            };
            const cleanup = () => {
                this.connection.off("presence", handler);
                clearTimeout(timer);
            };
            // 使用 prependListener 确保在 init() 中注册的全局 presence 处理器之前触发
            this.connection.prependListener("presence", handler);
            // 先启动计时再发送：同步响应会在 handler 内 cleanup，不会再创建新计时器
            resetTimer();
            try {
                this.connection.send(pres);
            } catch (error) {
                cleanup();
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    /**
     * 离开房间（XEP-0045 §7.14）
     *
     * 向自己的 occupant JID（`room/selfNick`）发送 unavailable presence，
     * 收到服务端回送的、带 110 的 unavailable self-presence 后 resolve。
     *
     * @param room 房间 JID
     * @param reason 离开原因，可选；作为 `<status/>` 随 presence 发送给房间
     * @param timeout 等待 unavailable self-presence 的超时毫秒数，默认 10000
     * @returns 收到 unavailable self-presence 后 resolve
     * @throws 未加入该房间、或昵称尚未确认（薛定谔房间）时 reject `Error`
     * @throws 服务端返回 error presence 时 reject `XMPPError`
     * @throws 超过 `timeout` 未收到 self-presence 时 reject `TimeoutError`
     */
    async leave(room: string | JID, reason?: string, timeout = 10_000) {
        // 规范化为 bare JID 用于房间查找
        const roomJid = typeof room === "string" ? new JID(room) : room;
        const bare = roomJid.bare;
        // 离开必须知道自己的昵称，无法构造 occupant JID 时只能拒绝
        const selfNick = this.rooms.get(bare)?.selfNick;
        if (!selfNick) throw new Error(`未加入房间${bare}`);

        // 构造完整的 occupant JID: room/nick
        const pres = XEP0045.createLeavePres(`${bare}/${selfNick}`, reason);

        // 不使用 sendAsync，因为 presence 的 id 回显不保证
        // 成功标志是收到 status code 110 的 self-presence，type=unavailable
        return new Promise<void>((resolve, reject) => {
            const timeoutId = setTimeout(() => {
                cleanup();
                reject(new DOMException("离开房间超时", "TimeoutError"));
            }, timeout);
            timeoutId.unref?.();

            const handler = (presence: Presence) => {
                if (presence.from.bare !== bare) return;

                if (presence.type === "error") {
                    cleanup();
                    reject(new XMPPError(presence.xml, "离开房间失败"));
                    return;
                }

                // self-presence → 离开成功
                if (presence.type === "unavailable" &&
                    presence.muc?.statuses?.includes(MUCStatusCode.SelfPresence)) {
                    cleanup();
                    log.debug("离开房间成功");
                    resolve();
                }
            };

            const cleanup = () => {
                this.connection.off("presence", handler);
                clearTimeout(timeoutId);
            };

            this.connection.on("presence", handler);
            try {
                this.connection.send(pres);
            } catch (error) {
                cleanup();
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    /**
     * 修改自己在房间中的昵称（XEP-0045 §7.6）
     *
     * 向 `room/新昵称` 发送不含 type 的 presence。一次改名会收到两条 self-presence
     * （都带 110）：旧昵称的 unavailable + 303、新昵称的 available；只有后者算完成。
     *
     * @param room 房间 JID，bare 或 full 均可，内部只取 bare
     * @param nick 新昵称；服务端可能改写并在响应里带 210（`NickAssigned`）
     * @returns 新昵称的 available self-presence
     * @throws 未加入该房间、或昵称尚未确认时**同步**抛 `Error`（本方法不是 async）
     * @throws 服务端回显同 id 的 error presence 时 reject `XMPPError`
     * @throws 10 秒内未收到新昵称的 self-presence 时 reject `TimeoutError`
     */
    setNick(room: string | JID, nick: string) {
        const roomJid = typeof room === "string" ? new JID(room) : room;
        if (!this.isJoined(roomJid)) throw new Error(`未加入房间${roomJid.bare}`);
        const pres = XEP0045.createSetNickPres(roomJid, nick);
        const id = pres.getAttribute("id")!;
        const targetRoomJid = `${roomJid.bare}/${nick}`;
        return new Promise<Presence>((resolve, reject) => {
            const timeoutId = setTimeout(() => {
                cleanup();
                reject(new DOMException("设置昵称超时", "TimeoutError"));
            }, 10_000);
            timeoutId.unref?.();
            const cleanup = () => {
                this.connection.off("presence", handler);
                clearTimeout(timeoutId);
            };

            const handler = (presence: Presence) => {
                // 错误响应：服务端回显相同 id 且 type=error
                if (presence.id === id && presence.type === "error") {
                    cleanup();
                    reject(new XMPPError(presence.xml, "设置昵称失败"));
                    return;
                }

                // §7.6：一次改名会收到两条 self-presence，都带 110：
                // 1. 旧昵称的 unavailable + 303（303 同时带出新昵称）；
                // 2. 新昵称的 available。
                // 必须先排除第 1 条：此时 rooms.selfNick 还是旧昵称，提前 resolve 会让
                // 随后的 leave()/setSubject() 继续用旧昵称。
                if (presence.type === "unavailable") return;
                const statuses = presence.muc?.statuses ?? [];
                if (!statuses.includes(MUCStatusCode.SelfPresence)) return;
                // 服务端可改写昵称并在响应里带 210（§7.6 Example 51），此时 from 不是请求的昵称
                if (
                    presence.from.full !== targetRoomJid &&
                    !statuses.includes(MUCStatusCode.NickAssigned)
                ) {
                    return;
                }
                cleanup();
                log.debug("设置昵称成功");
                resolve(presence);
            };
            this.connection.on("presence", handler);
            try {
                this.connection.send(pres);
            } catch (error) {
                cleanup();
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }


    /**
     * 请求发言权
     * @param room 房间jid
     */
    requestVoice(room: string | JID) {
        const roomJid = typeof room === "string" ? new JID(room) : room;
        if (!this.isJoined(roomJid)) throw new Error(`未加入房间${roomJid.bare}`);
        const pres = XEP0045.createRequestVoiceMsg(room);
        this.connection.send(pres);
    }

    /**
     * 设置房间主题
     * @param room 房间jid
     * @param subject 主题
     * @link https://xmpp.org/extensions/xep-0045.html#enter-subject
     */
    async setSubject(room: string | JID, subject: string) {
        const roomJid = typeof room === "string" ? new JID(room) : room;
        if (!this.isJoined(roomJid)) throw new Error(`未加入房间${roomJid.bare}`);
        const msg = XEP0045.createSetSubjectMsg(room, subject);
        const res = await this.connection.sendAsync(msg);
        if (res.getAttribute("type") === "error") {
            throw new XMPPError(res, "设置主题失败");
        } else if (res.getAttribute("type") === "groupchat") {
            log.debug("设置主题成功");
        }
    }

    /**
     * 踢出
     * @param room 房间jid
     * @param nick 室内昵称
     * @param reason 原因
     */
    async kick(room: string | JID, nick: string, reason?: string) {
        const roomJid = typeof room === "string" ? new JID(room) : room;
        if (!this.isJoined(roomJid)) throw new Error(`未加入房间${roomJid.bare}`);
        const iq = XEP0045.createSetRoleIq(room, nick, "none", reason);
        const res = await this.connection.sendAsync(iq);
        if (res.getAttribute("type") === "error") {
            throw new XMPPError(res, "踢人失败");
        } else if (res.getAttribute("type") === "result") {
            log.debug("踢人成功");
        }

    }

    /**
     * 封禁用户，将归属改为 outcast
     * @param room 房间id
     * @param jid 住户的jid
     * @param reason 原因
     */
    async ban(room: string | JID, jid: string | JID, reason?: string) {
        const roomJid = typeof room === "string" ? new JID(room) : room;
        if (!this.isJoined(roomJid)) throw new Error(`未加入房间${roomJid.bare}`);
        const iq = XEP0045.createSetAffiliationIq(room, jid, "outcast", reason);
        const res = await this.connection.sendAsync(iq);
        if (res.getAttribute("type") === "error") {
            throw new XMPPError(res, "禁言失败");
        } else if (res.getAttribute("type") === "result") {
            log.debug("禁言成功");
        }

    }

    /**
     * 设置住户角色（§8.3–§8.5 发言权、§9.6–§9.8 主持人）
     * @param room 房间 JID（只取 bare）
     * @param nick 住户昵称；传 JID 时取其 resource
     * @param role 目标角色（"none" 即踢出住户，等价于 kick）
     * @param reason 可选原因
     * @throws 未加入该房间、或 nick 的 JID 缺少 resource 时 reject Error；服务端返回 error IQ 时 reject XMPPError
     */
    async setRole(
        room: string | JID,
        nick: string | JID,
        role: MUCRole,
        reason?: string
    ): Promise<void> {
        const roomJid = typeof room === "string" ? new JID(room) : room;
        if (!this.isJoined(roomJid)) throw new Error(`未加入房间${roomJid.bare}`);
        // §17.4：角色变更 item 只带 nick 与 role，由服务端校验 moderator/admin 权限
        const iq = XEP0045.createSetRoleIq(roomJid, nick, role, reason);
        const res = await this.connection.sendAsync(iq);
        if (res.getAttribute("type") === "error") {
            throw new XMPPError(res, "设置角色失败");
        } else if (res.getAttribute("type") === "result") {
            log.debug("设置角色成功");
        }
    }

    /**
     * 设置用户归属（§9.1–§9.5、§10.3–§10.8）
     * 归属按 bare JID 跨会话持久维护（§5.2），不像角色依赖房内 occupant 身份（§5.1）；
     * 本方法作为归属名录管理接口不做 isJoined 检查，由服务端按 admin/owner 名录鉴权（§9、§10）。
     * @param room 房间 JID（只取 bare）
     * @param jid 用户 JID，统一取 bare JID
     * @param affiliation 目标归属
     * @param reason 可选原因
     * @throws 服务端返回 error IQ 时 reject XMPPError
     */
    async setAffiliation(
        room: string | JID,
        jid: string | JID,
        affiliation: MUCAffiliation,
        reason?: string
    ): Promise<void> {
        const roomJid = typeof room === "string" ? new JID(room) : room;
        // §17.4：归属变更 item 只带 bare jid 与 affiliation
        const iq = XEP0045.createSetAffiliationIq(roomJid, jid, affiliation, reason);
        const res = await this.connection.sendAsync(iq);
        if (res.getAttribute("type") === "error") {
            throw new XMPPError(res, "设置归属失败");
        } else if (res.getAttribute("type") === "result") {
            log.debug("设置归属成功");
        }
    }

    async getRoomConfig(room: string | JID) {
        const roomJid = typeof room === "string" ? new JID(room) : room;
        if (!this.isJoined(roomJid)) throw new Error(`未加入房间${roomJid.bare}`);
        const iq = XEP0045.createGetRoomConfigIq(room);
        const res = await this.connection.sendAsync(iq);
        if (res.getAttribute("type") === "error") {
            throw new XMPPError(res, "获取房间配置失败");
        }
        const formEl = res.getElementsByTagNameNS(XEP0004.NS, "x")[0];
        const form = XEP0004.parseFormEl(formEl).form;
        return form;
    }

    async setRoomConfig(room: string | JID, dataForm: DataForm) {
        const roomJid = typeof room === "string" ? new JID(room) : room;
        if (!this.isJoined(roomJid)) throw new Error(`未加入房间${roomJid.bare}`);
        const iq = XEP0045.createSetRoomConfigIq(room, dataForm);
        const res = await this.connection.sendAsync(iq);
        if (res.getAttribute("type") === "error") {
            throw new XMPPError(res, "设置房间配置失败");
        }
        return res;
    }

    /**
     * 创建私人群聊
     */
    async createPrivateRoom(room: string, roomName: string) {
        // 首先请求配置表单
        const form = await this.getRoomConfig(room);
        form.type = "submit";
        const fields = form.fields;
        for (const field of fields) {
            // 去除options
            delete field.options;
            switch (field.var) {
                // 设置房间名
                case "muc#roomconfig_roomname":
                    field.values = [roomName];
                    break;
                // 仅限成员
                case "muc#roomconfig_membersonly":
                    field.values = ["1"];
                    break;
                // 开启审核
                case "muc#roomconfig_moderatedroom":
                    field.values = ["1"];
                    break;
                // 不允许公开搜索
                case "muc#roomconfig_publicroom":
                    field.values = ["0"];
                    break;
                // 公开用户的JID
                case "muc#roomconfig_whois":
                    field.values = ["anyone"];
                    break;
            }
        }
        const res = await this.setRoomConfig(room, form);
        if (res.getAttribute("type") === "result") {
            log.debug("创建房间成功");
        } else if (res.getAttribute("type") === "error") {
            throw new Error(`创建房间失败: ${res.toXMLString()}`);
        } else {
            throw new Error(`未知的stanza类型: ${res.toXMLString()}`);
        }
    }

    /**
     * 创建公开频道
     * @param room 房间jid
     * @param roomName 房间名
     */
    async createPublicRoom(room: string, roomName: string) {
        // 首先请求配置表单
        const form = await this.getRoomConfig(room);
        form.type = "submit";
        const fields = form.fields;
        for (const field of fields) {
            // 去除options
            delete field.options;
            switch (field.var) {
                // 设置房间名
                case "muc#roomconfig_roomname":
                    field.values = [roomName];
                    break;
                // 开启公开搜索
                case "muc#roomconfig_publicroom":
                    field.values = ["1"];
                    break;
                // 公开用户的JID
                case "muc#roomconfig_whois":
                    field.values = ["anyone"];
                    break;
            }
        }
        const res = await this.setRoomConfig(room, form);
        if (res.getAttribute("type") === "result") {
            log.debug("创建房间成功");
        } else if (res.getAttribute("type") === "error") {
            throw new Error(`创建房间失败: ${res.toXMLString()}`);
        } else {
            throw new Error(`未知的stanza类型: ${res.toXMLString()}`);
        }
    }
}

declare module "../../stanza" {
    interface Presence {
        muc?: MUCUserPres;
    }
    /** 邀请/拒绝消息同样携带 muc#user 扩展 */
    interface Message {
        muc?: MUCUserPres;
    }
}

declare module "../../connection" {
    interface SocketEventMap {
        /** 有住户加入房间（含本人；本人 presence 的 statuses 含 110） */
        "muc:join": Presence & { type: null; muc: { item: MUCItem; statuses?: string[] } };
        /** 有住户离开房间（含本人；改名产生的旧昵称 unavailable 也算，§7.6） */
        "muc:leave": Presence & { type: "unavailable"; muc: { item: MUCItem; statuses?: string[] } };
        /** 接受到来自群聊的消息时触发（type="groupchat", body 为消息内容） */
        "muc:groupchat": Message & { type: "groupchat"; body: string };
        /** 收到群聊主题时触发（type="groupchat", subject 必存在, body 为 null） */
        "muc:subject": Message & { type: "groupchat"; subject: string; body: null };
        /** 收到房间转发的邀请消息（§7.8.2, message 携带 <x><invite/>） */
        "muc:mediated-invite": Message & { muc: MUCUserPres<"invite"> };
        // "muc:direct-invite"?: Presence;
        /** 收到房间转发的拒绝邀请消息（§7.8.3, message 携带 <x><decline/>） */
        "muc:decline": Message & { muc: MUCUserPres<"decline"> };
        /** 房间被销毁（muc 中 destroy 必存在） */
        "muc:destroy": Presence & { muc: MUCUserPres<"destroy"> };
        /** 有住户被踢出房间（307；本人被踢时 statuses 还含 110，§8.2） */
        "muc:kick": Presence & { type: "unavailable"; muc: { item: MUCItem; statuses: string[] } };
        /** 有住户被封禁（301；本人被封禁时 statuses 还含 110，§9.1） */
        "muc:ban": Presence & { type: "unavailable"; muc: { item: MUCItem; statuses: string[] } };
        /** 收到发言权审批表单消息（§8.6, FORM_TYPE 为 muc#request 的 data form） */
        "muc:voice-request": Message;
    }
}

export default XEP0045;
