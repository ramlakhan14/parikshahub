export type UserRole =
  | 'APPLICANT'
  | 'BOARD_ADMIN'
  | 'SUBJECT_EXPERT'
  | 'HUB_OPERATOR'
  | 'DEPARTMENT';

export interface AuthUser {
  userId: string;
  email: string;
  role: UserRole;
  applicantId?: string;
  departmentId?: string;
  hubId?: string;
  name: string;
}

export interface EventEnvelope<T = unknown> {
  eventId: string;
  eventType: string;
  version: number; // e.g. 1 or 2 (Scenario 17)
  occurredAt: string; // ISO timestamp from system clock
  traceId: string;
  producer: string;
  idempotencyKey: string;
  payload: T;
}

export interface JobEnvelope<T = unknown> {
  jobId: string;
  queue: string;
  priority: number; // 1 (bulk) .. 10 (urgent)
  attempts: number;
  maxAttempts: number;
  traceId: string;
  idempotencyKey: string;
  payload: T;
  createdAt: string;
}

export type AnswerOption = 'A' | 'B' | 'C' | 'D' | '';

export interface QuestionKeyEntry {
  questionNo: number;
  correctOptions: AnswerOption[]; // empty if dropped; >1 if multi-correct
  isDropped: boolean;
}

export interface NormalisationParams {
  normVersion: number;
  shiftStats: Record<string, { mean: number; stdDev: number; count: number }>;
  overallMean: number;
  overallStdDev: number;
}

export interface ServiceUrls {
  examIdentity: string;
  payment: string;
  allocation: string;
  scanningScoring: string;
  notification: string;
  simulators: string;
  gateway: string;
}
