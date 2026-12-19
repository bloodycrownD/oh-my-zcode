/**
 * History 虚拟文件系统的跨线共用类型。
 *
 * 只放路径层（history-path）、内容层（history-content）与检索层（history-search）互相要对上的名字；
 * 不含任何行为。契约层见 `@zcode/contracts` 的 `tools/history.ts`。
 */

/** 分支目录的两种形态：当前活跃分支，或不属于活跃分支的残留消息。 */
export type HistoryBranchKind = "active" | "discarded";

/** 虚拟文件系统里一个具体文件的定位。 */
export interface HistoryFileRef {
  /** 文件所属的会话 id。 */
  sessionId: string;
  /** 文件所属的分支目录。 */
  branch: HistoryBranchKind;
  /**
   * 文件种类：
   * - `sessionMeta`：会话目录下的 `meta.md`
   * - `branchMeta`：`branches/gen-XXXX/` 或 `branches/discarded/` 下的 `meta.md`
   * - `message`：消息文件 `<序号>.<role>.md`
   */
  file: "sessionMeta" | "branchMeta" | "message";
  /** 仅 `message` 文件有：从 1 开始的消息序号。 */
  ordinal?: number;
  /** 仅 `message` 文件有：对应消息的 id；存储层检索出的命中靠它对回文件。 */
  messageID?: string;
}
