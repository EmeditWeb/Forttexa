export interface DuplicateEnvKey {
  key: string;
  lines: number[];
}

export function findDuplicateEnvKeys(content: string): DuplicateEnvKey[];
export function formatDuplicateReport(duplicates: DuplicateEnvKey[]): string;
export function checkEnvFile(filePath: string):
  | { ok: true; report: "" }
  | { ok: false; report: string };
