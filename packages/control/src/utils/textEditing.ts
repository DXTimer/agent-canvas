import type React from "react";

type EditableTextElement = HTMLInputElement | HTMLTextAreaElement;

function charKind(char: string) {
  if (!char) return "space";
  if (/\s/.test(char)) return "space";
  if (/[A-Za-z0-9_]/.test(char)) return "word";
  return "punct";
}

function previousWordBoundary(value: string, position: number) {
  let index = Math.max(0, Math.min(position, value.length));
  while (index > 0 && charKind(value[index - 1]) === "space") index -= 1;
  const kind = charKind(value[index - 1]);
  while (index > 0 && charKind(value[index - 1]) === kind) index -= 1;
  return index;
}

function nextWordBoundary(value: string, position: number) {
  let index = Math.max(0, Math.min(position, value.length));
  while (index < value.length && charKind(value[index]) === "space") index += 1;
  const kind = charKind(value[index]);
  while (index < value.length && charKind(value[index]) === kind) index += 1;
  while (index < value.length && charKind(value[index]) === "space") index += 1;
  return index;
}

function lineStartBoundary(value: string, position: number) {
  return value.lastIndexOf("\n", Math.max(0, position - 1)) + 1;
}

function lineEndBoundary(value: string, position: number) {
  const index = value.indexOf("\n", position);
  return index === -1 ? value.length : index;
}

function setTextControlValue(element: EditableTextElement, value: string) {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function selectTextRange(element: EditableTextElement, start: number, end = start) {
  element.setSelectionRange(start, end);
  window.requestAnimationFrame(() => element.setSelectionRange(start, end));
}

function replaceTextRange(
  element: EditableTextElement,
  start: number,
  end: number,
  replacement = "",
) {
  const value = element.value;
  const nextValue = value.slice(0, start) + replacement + value.slice(end);
  const caret = start + replacement.length;
  setTextControlValue(element, nextValue);
  selectTextRange(element, caret);
}

function moveTextCaret(
  element: EditableTextElement,
  nextPosition: number,
  direction: "left" | "right",
  extendSelection: boolean,
) {
  const valueLength = element.value.length;
  const next = Math.max(0, Math.min(nextPosition, valueLength));
  if (!extendSelection) {
    selectTextRange(element, next);
    return;
  }
  const anchor =
    direction === "left" ? (element.selectionEnd ?? next) : (element.selectionStart ?? next);
  selectTextRange(element, Math.min(anchor, next), Math.max(anchor, next));
}

export function handleEditorKeyDown(event: React.KeyboardEvent<EditableTextElement>) {
  const element = event.currentTarget;
  if (element.disabled || element.readOnly) return false;
  const value = element.value;
  const start = element.selectionStart ?? 0;
  const end = element.selectionEnd ?? start;
  const collapseLeft = start !== end ? start : previousWordBoundary(value, start);
  const collapseRight = start !== end ? end : nextWordBoundary(value, end);
  const wordModifier = !event.metaKey && (event.altKey || event.ctrlKey);

  if (wordModifier && event.key === "ArrowLeft") {
    event.preventDefault();
    moveTextCaret(element, collapseLeft, "left", event.shiftKey);
    return true;
  }
  if (wordModifier && event.key === "ArrowRight") {
    event.preventDefault();
    moveTextCaret(element, collapseRight, "right", event.shiftKey);
    return true;
  }
  if (wordModifier && event.key === "Backspace") {
    event.preventDefault();
    replaceTextRange(element, collapseLeft, end);
    return true;
  }
  if (wordModifier && event.key === "Delete") {
    event.preventDefault();
    replaceTextRange(element, start, collapseRight);
    return true;
  }
  if (event.metaKey && !event.altKey && !event.ctrlKey && event.key === "ArrowLeft") {
    event.preventDefault();
    moveTextCaret(element, lineStartBoundary(value, start), "left", event.shiftKey);
    return true;
  }
  if (event.metaKey && !event.altKey && !event.ctrlKey && event.key === "ArrowRight") {
    event.preventDefault();
    moveTextCaret(element, lineEndBoundary(value, end), "right", event.shiftKey);
    return true;
  }
  if (event.metaKey && !event.altKey && !event.ctrlKey && event.key === "ArrowUp") {
    event.preventDefault();
    moveTextCaret(element, 0, "left", event.shiftKey);
    return true;
  }
  if (event.metaKey && !event.altKey && !event.ctrlKey && event.key === "ArrowDown") {
    event.preventDefault();
    moveTextCaret(element, value.length, "right", event.shiftKey);
    return true;
  }
  return false;
}
