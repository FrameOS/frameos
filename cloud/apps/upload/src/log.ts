// One JSON line per event, as the frame hub writes them. The relay logs
// counts and sizes only: never a file's name, a code, a token or an address.
type Fields = Record<string, string | number | boolean>;

function emit(level: "info" | "warn" | "error", event: string, fields?: Fields) {
  const line = JSON.stringify({ event, level, time: new Date().toISOString(), ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export const logInfo = (event: string, fields?: Fields) => emit("info", event, fields);
export const logWarn = (event: string, fields?: Fields) => emit("warn", event, fields);
export const logError = (event: string, fields?: Fields) => emit("error", event, fields);
