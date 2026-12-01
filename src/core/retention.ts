// 보존·파기 정책 — 설계서 §8.2.
// 개인정보는 "지우는 절차가 있다"가 아니라 "기한이 되면 자동으로 지워진다"여야 한다.
// 여기서는 판정만 한다(순수 함수). 실제 삭제 실행은 승인 후 별도 워커가 맡는다 — [승인 필요].
//
// 보존기간(일수)은 테넌트별 법적 검토 결과로만 채운다. 임의 기본값을 코드에 박지 않는다(§13-3).
import { assertTenantScope, type TenantScope } from './tenancy.ts';
import { maskPii } from './policyGuard.ts';

export const DAY_MS = 86_400_000;

/** §8.2 보존 대상 데이터 분류. 분류가 곧 파기 단위다. */
export type DataClass =
  | 'interaction_event'   // §8.1 이벤트(마스킹 완료)
  | 'transcript_masked'   // 마스킹된 대화 전문
  | 'recording'           // 음성 녹취 원본
  | 'pii_field'           // 수집 슬롯 중 개인정보 항목
  | 'consent_record'      // 동의 이력
  | 'audit_log'           // 접근·변경 감사로그
  | 'vector_index'        // RAG 색인(§11.1 네임스페이스 단위)
  | 'aggregate_metric';   // 식별성 제거된 집계 지표

export type Disposition = 'delete' | 'anonymize' | 'archive';

export interface DataClassSpec {
  id: DataClass;
  titleKo: string;
  /** 개인정보를 포함할 수 있는가 — true면 보존기간 미설정 시 저장 자체를 막는다. */
  mayContainPii: boolean;
  /** 파기 시 기본 처리 방식(기간은 여기에 두지 않는다). */
  disposition: Disposition;
}

export const DATA_CLASSES: readonly DataClassSpec[] = [
  { id: 'interaction_event', titleKo: '상호작용 이벤트', mayContainPii: false, disposition: 'delete' },
  { id: 'transcript_masked', titleKo: '대화 전문(마스킹)', mayContainPii: false, disposition: 'delete' },
  { id: 'recording', titleKo: '음성 녹취', mayContainPii: true, disposition: 'delete' },
  { id: 'pii_field', titleKo: '개인정보 수집 항목', mayContainPii: true, disposition: 'delete' },
  { id: 'consent_record', titleKo: '동의 이력', mayContainPii: true, disposition: 'archive' },
  { id: 'audit_log', titleKo: '감사로그', mayContainPii: false, disposition: 'archive' },
  { id: 'vector_index', titleKo: 'RAG 색인', mayContainPii: false, disposition: 'delete' },
  { id: 'aggregate_metric', titleKo: '집계 지표', mayContainPii: false, disposition: 'anonymize' },
];

export function dataClassSpec(id: DataClass): DataClassSpec {
  const s = DATA_CLASSES.find((d) => d.id === id);
  if (!s) throw new Error(`알 수 없는 데이터 분류: ${id} (설계서 §8.2)`);
  return s;
}

export interface RetentionRule {
  dataClass: DataClass;
  /** 보존기간(일). 테넌트 법적 검토로 확정된 값만 넣는다. */
  retentionDays: number;
  disposition: Disposition;
  /** 근거(법령·계약 조항). 빈 값이면 정책 검증에서 막힌다. */
  basisKo: string;
  /** 법무·개인정보 담당 승인 여부. false면 자동 파기를 실행하지 않는다. */
  approved: boolean;
}

export interface RetentionPolicy {
  tenantId: string;
  workspaceId?: string;
  rules: RetentionRule[];
}

export interface RetainedRecord {
  id: string;
  tenantId: string;
  workspaceId?: string;
  dataClass: DataClass;
  /** 보존기간 기산 시점(ISO8601). 통상 수집 시각. */
  createdAt: string;
  /** 분쟁·수사 등으로 파기 보류된 건 — 기한이 지나도 건드리지 않는다. */
  legalHold?: boolean;
  /** 이미 파기·비식별 처리된 건 */
  disposedAt?: string;
}

// ── 검증 ───────────────────────────────────────────────────────────────────────

/** 정책 오류 목록을 돌려준다(빈 배열이면 통과). 예외 대신 목록 — 설정 화면에서 한 번에 보여주기 위함. */
export function validateRetentionPolicy(policy: RetentionPolicy): string[] {
  const errors: string[] = [];
  if (!policy || !policy.tenantId) errors.push('tenant_id 누락 (§11.1)');

  // 설정 화면이 한 번에 다 보기 위해 목록을 돌려주는 함수다 — **채우는 중인 폼에서 던지면**
  // 그 화면은 오류를 하나도 못 보여주고 빈 화면이 된다(품질기준 §1). 빠진 값도 오류 한 줄로 적는다.
  const rules = Array.isArray(policy?.rules) ? policy.rules : [];
  if (!Array.isArray(policy?.rules)) errors.push('보존 규칙 목록(rules)이 없다 (§8.2)');

  const seen = new Set<DataClass>();
  for (const r of rules) {
    let spec: DataClassSpec;
    try {
      spec = dataClassSpec(r?.dataClass);
    } catch {
      errors.push(`알 수 없는 데이터 분류: ${String(r?.dataClass)}`);
      continue;
    }
    if (seen.has(r.dataClass)) errors.push(`분류 중복: ${r.dataClass}`);
    seen.add(r.dataClass);

    if (!Number.isInteger(r.retentionDays) || r.retentionDays <= 0) {
      errors.push(`${r.dataClass}: 보존기간은 1일 이상의 정수여야 한다`);
    }
    if (typeof r.basisKo !== 'string' || !r.basisKo.trim()) errors.push(`${r.dataClass}: 보존 근거가 비어 있다 (§8.2)`);
    if (spec.mayContainPii && !r.approved) {
      errors.push(`${r.dataClass}: 개인정보 포함 분류는 승인 전 자동 파기를 실행할 수 없다 [승인 필요]`);
    }
  }

  for (const spec of DATA_CLASSES) {
    if (spec.mayContainPii && !seen.has(spec.id)) {
      errors.push(`${spec.id}: 개인정보 포함 분류에 보존 규칙이 없다 — 저장 금지 (§8.2)`);
    }
  }
  return errors;
}

// ── 저장 가능 판정(§8.2) ────────────────────────────────────────────────────────
//
// 위 `DataClassSpec.mayContainPii` 주석은 "보존기간 미설정 시 **저장 자체를 막는다**"라고 적어 뒀는데,
// 그것을 실제로 막을 수 있는 함수가 없었다. `validateRetentionPolicy` 는 **오류 문자열 목록**을 돌려주므로
// 설정 화면은 읽을 수 있어도 **저장하는 코드는 물어볼 데가 없다** — 문자열을 부분 일치로 뒤져서 판정하는
// 코드가 생기면 문구를 다듬는 순간 조용히 통과한다. 그래서 묻는 자리를 함수 하나로 연다.
//
// 막는 사고: **보존기간을 정하지 않은 채 개인정보가 먼저 쌓인다.** 한 번 쌓이면 기한을 나중에 정해도
// 이미 들어온 건의 기산 시점은 되돌릴 수 없고, 정책이 없으니 `decide` 는 영원히 `blocked` 를 낸다 —
// **지울 근거도 지울 기한도 없는 개인정보**가 남는다. 그래서 개인정보 포함 분류는 규칙이 없거나
// 미승인이면 **저장을 거절**한다(파기 쪽 `decide` 와 같은 조건이다 — 두 규칙이 갈리면 저장은 되는데
// 파기는 안 되는 조합이 생긴다).
//
// 개인정보를 담지 않는 분류는 규칙이 없어도 **막지 않는다** — 막으면 설정을 다 채우기 전에는
// 이벤트 한 건도 못 쌓아 도입 자체가 불가능해진다. 대신 경고로 드러낸다(조용히 넘기지 않는다).

export type StorabilityCode = 'E_UNKNOWN_CLASS' | 'E_NO_RULE' | 'E_NOT_APPROVED' | 'E_RULE_INVALID';

export type StorabilityVerdict =
  | { allowed: true; warningKo?: string }
  | { allowed: false; code: StorabilityCode; reasonKo: string };

/**
 * 이 분류를 지금 저장해도 되는가(§8.2). 판정만 하고 던지지 않는다 —
 * 호출자가 "거절"과 "경고"를 구분해 처리할 수 있어야 하기 때문이다.
 *
 * **던지지 않는다는 약속을 규칙 목록이 깨뜨리지 않게 한다.** `rules` 가 배열이 아닌 정책
 * (타입이 없는 호스트가 `{ tenantId }` 만 넘긴 경우)에서 종전 구현은 `TypeError` 로 끝났다 —
 * 게이트가 예외로 죽으면 호출자는 "거절"과 "게이트가 고장났다"를 구분할 수 없고, 저장 경로에서
 * 그 예외를 삼키는 코드가 한 줄이라도 있으면 **게이트가 꺼진 채 개인정보가 쌓인다**.
 * 규칙이 없는 것으로 보는 쪽이 안전한 방향이다(개인정보 분류는 그대로 거절된다).
 */
export function canStore(policy: RetentionPolicy, dataClass: DataClass): StorabilityVerdict {
  let spec: DataClassSpec;
  try {
    spec = dataClassSpec(dataClass);
  } catch {
    return { allowed: false, code: 'E_UNKNOWN_CLASS', reasonKo: `알 수 없는 데이터 분류: ${dataClass} (설계서 §8.2)` };
  }
  const rules = Array.isArray(policy?.rules) ? policy.rules : [];
  const rule = rules.find((r) => r?.dataClass === dataClass);
  if (!rule) {
    if (spec.mayContainPii) {
      return {
        allowed: false,
        code: 'E_NO_RULE',
        reasonKo: `${spec.titleKo}: 보존 규칙이 없어 저장할 수 없습니다 — 기한 없는 개인정보는 지울 근거도 없습니다 (설계서 §8.2)`,
      };
    }
    return { allowed: true, warningKo: `${spec.titleKo}: 보존 규칙이 없습니다 — 자동 파기 대상이 되지 않습니다 (설계서 §8.2)` };
  }
  if (spec.mayContainPii && !rule.approved) {
    return {
      allowed: false,
      code: 'E_NOT_APPROVED',
      reasonKo: `${spec.titleKo}: 보존 규칙이 미승인 상태라 저장할 수 없습니다 [승인 필요]`,
    };
  }
  // **규칙이 있다는 것과 그 규칙으로 기한을 산출할 수 있다는 것은 다르다.** 종전 구현은 규칙의
  // 존재와 승인만 보고 통과시켰는데, `retentionDays` 가 0·음수·정수 아님이면 `decide` 는 기한을
  // 산출하지 못해 그 레코드를 **영원히 `blocked`** 로 적는다 — 위 머리말이 막겠다고 적어 둔
  // "지울 근거도 지울 기한도 없는 개인정보"가 **규칙이 있는 상태로** 생긴다. 저장 판정과 파기
  // 판정이 갈리는 유일하게 남아 있던 자리였고, 둘을 `retentionDaysUsable` 하나로 묻게 해서 닫는다
  // (숫자 조건을 여기 다시 쓰면 한쪽만 고쳐지는 날이 온다, §2).
  if (!retentionDaysUsable(rule.retentionDays)) {
    return {
      allowed: false,
      code: 'E_RULE_INVALID',
      reasonKo: `${spec.titleKo}: 보존기간으로 파기 기한을 산출할 수 없어 저장할 수 없습니다 `
        + `— 이 규칙으로 저장하면 파기 판정이 영구히 보류됩니다 (설계서 §8.2)`,
    };
  }
  return { allowed: true };
}

/** 저장 경로에서 쓰는 강제형. 거절 사유를 그대로 던진다 — 통과시키면 되돌릴 수 없다. */
export function assertStorable(policy: RetentionPolicy, dataClass: DataClass): void {
  const v = canStore(policy, dataClass);
  if (!v.allowed) throw new Error(v.reasonKo);
}

/**
 * `canStore` 와 **같은 이유로** 규칙 목록을 방어한다(위 주석): `rules` 가 배열이 아니면 종전에는
 * `decide` 가 `TypeError` 로 끝났고, 그러면 `planDisposition` 이 통째로 예외가 되어 **그날 만 건의
 * 파기가 전부 밀린다** — 이 파일이 "손상된 한 건 때문에 전체를 멈추지 않는다"고 적어 둔 것과
 * 같은 실패를 정책 한 칸이 일으키는 셈이다. 규칙이 없는 것으로 보면 그 건은 `blocked` 로
 * **보고서에 남고** 운영이 해소할 수 있다.
 */
export function ruleFor(policy: RetentionPolicy, dataClass: DataClass): RetentionRule | undefined {
  if (!Array.isArray(policy?.rules)) return undefined;
  return policy.rules.find((r) => r?.dataClass === dataClass);
}

// ── 만료 판정(순수 함수) ────────────────────────────────────────────────────────

/**
 * 이 보존기간으로 파기 기한을 산출할 수 있는가. **저장 판정(`canStore`)과 파기 판정(`decide`)이
 * 같은 함수로 묻는다** — 숫자 조건을 두 곳에 쓰면 한쪽만 고쳐지는 날이 오고, 그 조합은
 * "저장은 되는데 파기는 안 되는" 쪽으로만 틀린다(§2·§8.2).
 */
export function retentionDaysUsable(retentionDays: unknown): boolean {
  return Number.isInteger(retentionDays) && (retentionDays as number) > 0;
}

/** 기산 시각 + 보존기간. 잘못된 날짜는 조용히 넘기지 않는다. */
export function expiresAt(createdAt: string, retentionDays: number): string {
  const t = Date.parse(createdAt);
  if (Number.isNaN(t)) throw new Error(`기산 시각을 해석할 수 없다: ${JSON.stringify(createdAt)}`);
  if (!retentionDaysUsable(retentionDays)) {
    throw new Error(`보존기간이 유효하지 않다: ${retentionDays}`);
  }
  const at = new Date(t + retentionDays * DAY_MS);
  if (Number.isNaN(at.getTime())) throw new Error(`보존기간이 표현 가능한 시각 범위를 넘는다: ${retentionDays}`);
  return at.toISOString();
}

export type RetentionStatus =
  | 'retained'      // 보존 기간 내
  | 'due'           // 기한 경과 — 파기 대상
  | 'held'          // 기한 경과했으나 법적 보류
  | 'disposed'      // 이미 처리됨
  | 'blocked';      // 규칙 없음 또는 미승인 — 실행 불가

export interface RetentionDecision {
  recordId: string;
  dataClass: DataClass;
  status: RetentionStatus;
  expiresAt?: string;
  disposition?: Disposition;
  reasonKo: string;
}

/**
 * 레코드 1건의 처리 판정. now를 주입받아 시간 의존성을 제거한다.
 *
 * **현재 시각은 던지고 기산 시각은 던지지 않는다.** 둘을 같이 취급하면 안 되는 이유가 있다 —
 * 현재 시각이 틀리면 모든 레코드의 판정이 똑같이 무의미하므로(설정 오류) 그 자리에서 멈추는 것이
 * 맞지만, 기산 시각이 **한 건만** 손상된 경우에 던지면 `planDisposition` 이 통째로 예외로 끝나
 * **그날 만 건의 파기가 전부 밀린다**(그리고 다음 날도, 그 한 건을 고칠 때까지 영구히).
 * 되돌릴 수 없는 쪽은 지우는 것이 아니라 **지우지 못하는 것**이다(§8.2 — 기한이 지난 개인정보가
 * 남는다). 그래서 해석할 수 없는 기산 시각은 `blocked` 로 **드러내고** 나머지는 계속 간다
 * (§9.3 — 한 건의 실패를 통째 실패로 만들지 않는다. `executeDisposition` 의 5번과 같은 규칙이다).
 * 조용히 넘기는 것이 아니다: `blocked` 는 운영이 반드시 해소해야 하는 건으로 집계된다.
 */
export function decide(record: RetainedRecord, policy: RetentionPolicy, nowIso: string): RetentionDecision {
  const base = { recordId: record.id, dataClass: record.dataClass };
  const now = Date.parse(nowIso);
  if (Number.isNaN(now)) throw new Error(`현재 시각을 해석할 수 없다: ${JSON.stringify(nowIso)}`);
  if (record.disposedAt) {
    return { ...base, status: 'disposed', reasonKo: `이미 처리됨(${record.disposedAt})` };
  }
  const rule = ruleFor(policy, record.dataClass);
  if (!rule) {
    return { ...base, status: 'blocked', reasonKo: `보존 규칙 미정의: ${record.dataClass} (§8.2)` };
  }
  if (!rule.approved) {
    return { ...base, status: 'blocked', reasonKo: `보존 규칙 미승인 — 자동 파기 보류 [승인 필요]` };
  }

  let exp: string;
  try {
    exp = expiresAt(record.createdAt, rule.retentionDays);
  } catch {
    // 기산 시각·보존기간을 읽을 수 없는 건은 **지울 기한을 모른다**. 값을 되싣지 않는다(§10.3 —
    // 호스트가 넣은 문자열에 무엇이 들어 있을지 알 수 없다).
    return {
      ...base,
      status: 'blocked',
      reasonKo: '기산 시각 또는 보존기간을 해석할 수 없어 파기 기한을 산출할 수 없다 (§8.2)',
    };
  }

  if (Date.parse(exp) > now) {
    return { ...base, status: 'retained', expiresAt: exp, reasonKo: `보존기간 ${rule.retentionDays}일 내` };
  }
  if (record.legalHold) {
    return { ...base, status: 'held', expiresAt: exp, reasonKo: '기한 경과했으나 법적 보류 중' };
  }
  return {
    ...base,
    status: 'due',
    expiresAt: exp,
    disposition: rule.disposition,
    reasonKo: `보존기간 ${rule.retentionDays}일 경과 — ${rule.disposition}`,
  };
}

export interface DispositionPlan {
  tenantId: string;
  generatedAt: string;
  decisions: RetentionDecision[];
  /** 즉시 실행 대상 */
  due: RetentionDecision[];
  /** 규칙 미정의·미승인으로 실행할 수 없는 건 — 운영에서 반드시 해소해야 한다 */
  blocked: RetentionDecision[];
  held: RetentionDecision[];
}

/**
 * 파기 계획 산출. 계획만 만들고 실행하지 않는다("build now, activate on approval").
 * 다른 테넌트의 레코드가 섞여 들어오면 §11.1 위반으로 즉시 실패한다.
 *
 * **워크스페이스도 같은 무게로 본다.** `RetainedRecord.workspaceId` 는 선언만 되어 있고 이 함수가
 * 보지 않았다 — 그래서 워크스페이스 스코프 정책(부서·브랜드별 보존기간)으로 스윕을 돌리면
 * **같은 테넌트의 다른 워크스페이스 데이터가 그 정책의 기한으로 지워졌다.** 타입은 통과하고
 * 테넌트 검사도 통과하므로 어디서도 터지지 않으며, 증상은 "우리 부서 녹취가 왜 없지"로 몇 달 뒤에
 * 나타난다(되돌릴 수 없다). 워크스페이스를 선언한 정책은 **그 워크스페이스 레코드만** 받는다 —
 * 워크스페이스가 적혀 있지 않은 레코드도 그 소속을 증명할 수 없으므로 받지 않는다.
 * 테넌트 전역 정책(선언 없음)은 종전과 같다(레코드의 워크스페이스를 보지 않는다).
 */
export function planDisposition(
  records: readonly RetainedRecord[],
  policy: RetentionPolicy,
  nowIso: string,
): DispositionPlan {
  const scope: TenantScope = policy.workspaceId !== undefined
    ? { tenantId: policy.tenantId, workspaceId: policy.workspaceId }
    : { tenantId: policy.tenantId };
  assertTenantScope(scope);
  for (const r of records) {
    // 식별자에 개인정보가 섞여 있을 수 있다(통화 id 에 발신번호를 쓰는 호스트가 있다) — 사유 문구는
    // 로그·오류 리포트로 흘러가므로 마스킹을 지난다(§10.3).
    if (r.tenantId !== policy.tenantId) {
      throw new Error(`파기 계획에 타 테넌트 레코드 포함: ${maskPii(r.id).text} (설계서 §11.1)`);
    }
    if (scope.workspaceId !== undefined && r.workspaceId !== scope.workspaceId) {
      throw new Error(
        `파기 계획에 다른 워크스페이스 레코드 포함: ${maskPii(r.id).text} ` +
        `(정책 ${scope.workspaceId} ≠ 레코드 ${r.workspaceId === undefined ? '미선언' : maskPii(r.workspaceId).text}, 설계서 §11.1)`,
      );
    }
  }
  const decisions = records.map((r) => decide(r, policy, nowIso));
  return {
    tenantId: policy.tenantId,
    generatedAt: nowIso,
    decisions,
    due: decisions.filter((d) => d.status === 'due'),
    blocked: decisions.filter((d) => d.status === 'blocked'),
    held: decisions.filter((d) => d.status === 'held'),
  };
}
