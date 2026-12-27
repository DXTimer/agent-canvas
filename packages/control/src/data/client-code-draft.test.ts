import { expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import { completedCodeDraft, parseCodeDraft } from "./client-code-draft";

test("draft result is bound to the exact root turn and native item snapshot", () => {
 const base = {sessionId:"s",providerInstanceId:"p",providerKind:"codex-cli" as const,timestamp:"now",turnId:"turn"};
 const final = JSON.stringify({title:"Fix greeting",body:"Correct the spelling."});
 const events: RuntimeEvent[] = [
  {...base,type:"message_chunk",role:"assistant",itemId:"i",text:final.slice(0,12)},
  {...base,type:"turn_finished",turnId:"child",parentThreadId:"root",stopReason:"completed",assistantTextSnapshot:'{"title":"Wrong","body":""}'},
  {...base,type:"message_chunk",role:"assistant",itemId:"i",contentMode:"snapshot",text:final},
  {...base,type:"turn_finished",stopReason:"completed"},
 ];
 expect(completedCodeDraft(events,"turn")).toEqual({title:"Fix greeting",body:"Correct the spelling."});
 expect(completedCodeDraft(events,"other")).toBeUndefined();
 expect(()=>completedCodeDraft([...events,{...base,type:"turn_finished",stopReason:"interrupted"}],"turn")).toThrow("unchanged");
 expect(()=>parseCodeDraft('{"title":"x","body":"y","publish":true}')).toThrow("invalid");
});
