export function summarizeConversationText(text: string) {
  return text.replace(/\s+/g, " ").trim().slice(0, 180);
}
