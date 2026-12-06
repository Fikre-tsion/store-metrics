/**
 * lib/dataset.ts
 *
 * Dataset reference date and coverage window.
 *
 * The bundled CSV is a historical export (May to October 2025). The newest
 * order and return in it are dated 2025-10-27, so relative periods such as
 * "last week" must be resolved against THAT date, not against the machine's
 * clock. Otherwise every preset would point at a period the file knows nothing
 * about.
 *
 * Configuration (both optional, YYYY-MM-DD):
 *   DATASET_AS_OF          last day the data is known to cover (default 2025-10-27)
 *   DATASET_COVERAGE_START first day the data is known to cover (default 2025-05-01)
 *
 * Invalid values fall back to the defaults rather than failing the request.
 */

import { isValidIsoDate } from "./metrics";

export const DEFAULT_DATASET_AS_OF = "2025-10-27";
export const DEFAULT_COVERAGE_START = "2025-05-01";

export interface DatasetConfig {
  /** Reference "today" for presets, and the last covered day. */
  asOf: string;
  /** First covered day. */
  coverageStart: string;
  /** Last covered day. Always equal to asOf. */
  coverageEnd: string;
}

/** Any string map, so process.env can be passed directly. */
export type DatasetEnv = Record<string, string | undefined>;

export function getDatasetConfig(env: DatasetEnv = process.env): DatasetConfig {
  const rawAsOf = env.DATASET_AS_OF?.trim();
  const asOf = rawAsOf && isValidIsoDate(rawAsOf) ? rawAsOf : DEFAULT_DATASET_AS_OF;

  const rawStart = env.DATASET_COVERAGE_START?.trim();
  const coverageStart =
    rawStart && isValidIsoDate(rawStart) && rawStart <= asOf ? rawStart : DEFAULT_COVERAGE_START;

  return {
    asOf,
    coverageStart: coverageStart <= asOf ? coverageStart : asOf,
    coverageEnd: asOf,
  };
}
