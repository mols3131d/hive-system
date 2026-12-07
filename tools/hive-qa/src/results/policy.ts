export const MIB = 1024 * 1024;
export const DELETE_RECORD = 2048;
export const DELETE_BUDGET = 3 * DELETE_RECORD;

export type Tools = Record<
  "hive" | "hive_sha256" | "hive_source_sha" | "dolt" | "dolt_sha256",
  string
>;
export interface Policy {
  schema: number;
  config_path: string;
  config_sha256: string;
  capacity_bytes: number;
  deletion_budget: number;
  private_raw_seconds: number;
  shareable_copy_seconds: number;
  adopted?: number;
}
