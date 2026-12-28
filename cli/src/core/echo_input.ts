const MAX_ECHOED_CHARACTERS = 64;

/**
 * Render user-supplied text for an error message: JSON-quoted so ESC and every other control character (including the
 * C1 range and DEL) is escaped, and cut to 64 characters with an ellipsis so a huge argument is not echoed in full.
 */
export function echoInput(value: unknown): string {
  const characters = [...String(value)];
  const text = characters.length > MAX_ECHOED_CHARACTERS ? `${characters.slice(0, MAX_ECHOED_CHARACTERS).join("")}…` : characters.join("");
  return JSON.stringify(text).replace(/[\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
