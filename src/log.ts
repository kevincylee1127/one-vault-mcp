/**
 * Metadata-only logging (design T10). Never pass note content, tokens,
 * OAuth codes, or matched secret text to this function.
 */
export interface LogEvent {
  event: string;
  user?: string;
  client?: string;
  tool?: string;
  path?: string;
  oldSha?: string;
  newSha?: string;
  commit?: string;
  result: string;
  rule?: string;
  status?: number;
}

export type Logger = (e: LogEvent) => void;

export const consoleLogger: Logger = (e) => {
  console.log(JSON.stringify({ t: new Date().toISOString(), ...e }));
};

export const silentLogger: Logger = () => {};
