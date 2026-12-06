export interface AuthUser {
  userId: string;
  email: string;
  role: 'APPLICANT' | 'BOARD_ADMIN' | 'SUBJECT_EXPERT' | 'HUB_OPERATOR' | 'DEPARTMENT';
  name: string;
  applicantId?: string;
  departmentId?: string;
  hubId?: string;
}

const API_BASE = (import.meta.env.VITE_API_URL as string | undefined) || '';

export async function apiFetch<T = unknown>(
  path: string,
  opts?: { method?: string; token?: string; body?: unknown }
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (opts?.token) headers['authorization'] = `Bearer ${opts.token}`;
  if (opts?.body !== undefined) headers['content-type'] = 'application/json';

  const res = await fetch(`${API_BASE}${path}`, {
    method: opts?.method || 'GET',
    headers,
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // plain text
  }
  return { status: res.status, data: data as T };
}

export function getAdmitCardPdfUrl(applicantId: string): string {
  return `${API_BASE}/api/admit-cards/download/${applicantId}`;
}
