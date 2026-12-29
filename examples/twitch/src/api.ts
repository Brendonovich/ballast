import { Rpc } from "effect/rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

export const ChatLine = Schema.Struct({
  id: Schema.String,
  userName: Schema.String,
  userLogin: Schema.String,
  color: Schema.String,
  text: Schema.String,
});
export type ChatLine = Schema.Schema.Type<typeof ChatLine>;

export const ChatApi = RpcGroup.make(
  Rpc.make("History", { success: Schema.Array(ChatLine) }),
  Rpc.make("Messages", { stream: true, success: ChatLine }),
);
