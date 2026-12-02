export interface ReplyError {
  message: string;
  code?: string | number;
  completed?: number;
  remainingIds?: string[];
  stale?: { id: string; baseRev: number; rev: number }[];
}

export type Reply<T> = { ipcResult: 1; ok: true; value: T }
  | { ipcResult: 1; ok: false; error: ReplyError };

declare const ipcResult: {
  captureIpcResult<T>(operation: () => T | Promise<T>): Promise<Reply<T>>;
  unwrapIpcResult<T>(result: Reply<T>): T;
  unwrapIpcResult<T>(result: T): T;
};
export default ipcResult;
