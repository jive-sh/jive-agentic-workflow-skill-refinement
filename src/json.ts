import { Formatter } from "effect";

/** JSON as the workflow writes it to a file, one space per level. A stored file is checked by its hash, so this layout stays. */
export const fileJson = (value: unknown): string => Formatter.formatJson(value, { space: 1 });
