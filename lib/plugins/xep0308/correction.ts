import { XMPPElement } from "@/ltx/Element";
import { Message, type MsgType } from "@/stanza";
import type { JID } from "@/JID";

/**
 * XEP-0308: Last Message Correction
 *
 * 提供消息更正功能，允许用户更正已发送的消息。
 * @see https://xmpp.org/extensions/xep-0308.html
 * @version 1.2.1 (2022-05-17)
 */
export class Correction {
    static readonly NS = "urn:xmpp:message-correct:0";

    /**
     * 解析消息更正元素
     *
     * 从 XML 元素中解析更正请求信息。
     *
     * @param replaceEl - 要解析的更正 XML 元素
     * @throws {Error} 当元素命名空间不合法或缺少必要属性时抛出错误
     */
    static parseReplaceEl(replaceEl: XMPPElement) {
        if (replaceEl.namespaceURI !== Correction.NS) {
            throw new Error(`非法命名空间的消息更正元素: ${replaceEl.toXMLString()}`);
        }

        const id = replaceEl.getAttribute("id");
        if (!id) {
            throw new Error(`消息更正元素缺少 id: ${replaceEl.toXMLString()}`);
        }

        return {
            replace: { id },
        };
    }

    /**
     * 创建消息更正元素
     *
     * 创建一个 <replace/> 元素，指向要被更正的原消息 ID。
     *
     * @param id - 要更正的原消息的唯一标识符
     * @returns 返回创建的更正 XML 元素
     */
    static createReplaceEl(id: string) {
        const replace = XMPPElement.createElementNS(Correction.NS, "replace", {
            id,
        });
        return replace;
    }

    /**
     * 构造一条包含更正内容的消息
     *
     * 消息体为更正后的正文，并附带指向原消息的 <replace/> 元素。
     *
     * @param to - 消息接收者的 JID
     * @param replaceId - 要更正的原消息 ID
     * @param newBody - 更正后的消息正文
     * @param type - 消息类型，应与原始消息一致
     * @returns 可直接发送的消息
     */
    static createCorrectionMessageEl(
        to: string | JID,
        replaceId: string,
        newBody: string,
        type: MsgType,
    ) {
        const message = Message.createMessage(to, newBody, type);
        message.appendChild(Correction.createReplaceEl(replaceId));
        return message;
    }

    /**
     * 基于原消息构造更正消息
     *
     * 克隆原消息的完整载荷（subject、thread、多语言正文及其他扩展），
     * 只替换第一处 `<body>` 并追加指向原消息的 `<replace/>`。
     * 副本去掉 `from` 与原 `id`：客户端发出的 stanza 不带 `from`，
     * 新 id 由发送层生成，原 id 仅用于 `<replace/>`。
     *
     * @param original - 要更正的原消息（应为本端已发送的消息）
     * @param newBody - 更正后的消息正文
     * @throws {Error} 原消息缺少 `to` 或 `id` 时抛出错误
     * @returns 可直接发送的消息
     */
    static createCorrectionFromMessageEl(original: Message, newBody: string) {
        if (!original.to) {
            throw new Error("原始消息缺少 to 属性");
        }
        if (!original.id) {
            throw new Error("原始消息缺少 id 属性，无法更正");
        }

        const message = original.xml.cloneNode(true);
        message.removeAttribute("from");
        message.removeAttribute("id");

        /** 待更正的正文；原消息没有正文时追加一个 */
        const bodyEl = Array.from(message.children).find(
            (child) => child.tagName === "body",
        );
        if (bodyEl) {
            bodyEl.textContent = newBody;
        } else {
            /** 新建的正文元素 */
            const body = XMPPElement.createElement("body");
            body.textContent = newBody;
            message.appendChild(body);
        }

        message.appendChild(Correction.createReplaceEl(original.id));
        return message;
    }

    /**
     * 检查消息是否包含更正标记
     *
     * @param msg - 要检查的消息对象
     * @returns 如果消息包含 <replace/> 更正标记则返回 true
     */
    static isCorrection(msg: Message) {
        return msg.replace != null;
    }
}

export default Correction;
