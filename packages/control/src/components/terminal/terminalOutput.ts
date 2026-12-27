export function repairTerminalOutput(text: string) {
  return text
    .replace(/\ufffd[^\u0007]*(?:\u0007q?|\x1b\\)/g, "")
    .replace(/(\x1b\[\?2026[hl])q(?=\x1b|$)/g, "$1");
}

export function isTerminalGeneratedResponse(text: string) {
  const rest = text
    .replace(/\x1b\[\?[0-9;]*[cn]/g, "")
    .replace(/\x1b\[[0-9;]*[Rn]/g, "")
    .replace(/\x1b\][^\u0007]*(?:\u0007|\x1b\\)/g, "")
    .replace(/\x1bP.*?\x1b\\/g, "");
  return rest.length === 0 && rest !== text;
}
