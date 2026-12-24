// Backend quota labels are Vietnamese and double as identity keys (tray pin,
// warning thresholds, supplementary checks). Translate them only when painting;
// never store or compare the result.

import { currentLang, type Lang } from "./i18n";

type Translation = Record<Exclude<Lang, "vi">, string>;

const EXACT: Record<string, Translation> = {
  "Tuần": { en: "Weekly", zh: "每周", ja: "週間", ko: "주간", es: "Semanal", de: "Wöchentlich", fr: "Hebdomadaire" },
  "Tháng": { en: "Monthly", zh: "每月", ja: "月間", ko: "월간", es: "Mensual", de: "Monatlich", fr: "Mensuel" },
  "Ngày": { en: "Daily", zh: "每日", ja: "日次", ko: "일간", es: "Diario", de: "Täglich", fr: "Quotidien" },
  "Phiên": { en: "Session", zh: "会话", ja: "セッション", ko: "세션", es: "Sesión", de: "Sitzung", fr: "Session" },
  "Số dư": { en: "Balance", zh: "余额", ja: "残高", ko: "잔액", es: "Saldo", de: "Guthaben", fr: "Solde" },
  "Yêu cầu": { en: "Requests", zh: "请求", ja: "リクエスト", ko: "요청", es: "Solicitudes", de: "Anfragen", fr: "Requêtes" },
  "Giới hạn": { en: "Limit", zh: "限额", ja: "上限", ko: "한도", es: "Límite", de: "Limit", fr: "Limite" },
  "Gia hạn": { en: "Renewal", zh: "续订", ja: "更新", ko: "갱신", es: "Renovación", de: "Verlängerung", fr: "Renouvellement" },
  "Vượt hạn mức": { en: "Overage", zh: "超额", ja: "超過分", ko: "초과 사용", es: "Excedente", de: "Mehrverbrauch", fr: "Dépassement" },
  "Hạn mức key": { en: "Key limit", zh: "密钥限额", ja: "キー上限", ko: "키 한도", es: "Límite de clave", de: "Schlüssellimit", fr: "Limite de clé" },
  "Ngân sách tháng": { en: "Monthly budget", zh: "每月预算", ja: "月間予算", ko: "월 예산", es: "Presupuesto mensual", de: "Monatsbudget", fr: "Budget mensuel" },
  "Chi phí 30 ngày": { en: "30-day cost", zh: "30 天费用", ja: "30日間の費用", ko: "30일 비용", es: "Coste de 30 días", de: "30-Tage-Kosten", fr: "Coût sur 30 jours" },
  "Chi tiết (30d)": { en: "Details (30d)", zh: "详情 (30d)", ja: "詳細 (30d)", ko: "세부 정보 (30d)", es: "Detalles (30d)", de: "Details (30d)", fr: "Détails (30d)" },
  "Yêu cầu/phút": { en: "Requests/min", zh: "请求/分钟", ja: "リクエスト/分", ko: "요청/분", es: "Solicitudes/min", de: "Anfragen/Min.", fr: "Requêtes/min" },
  "Tokens/phút": { en: "Tokens/min", zh: "Tokens/分钟", ja: "Tokens/分", ko: "Tokens/분", es: "Tokens/min", de: "Tokens/Min.", fr: "Tokens/min" },
  "Cache hit/phút": { en: "Cache hits/min", zh: "缓存命中/分钟", ja: "キャッシュヒット/分", ko: "캐시 적중/분", es: "Aciertos de caché/min", de: "Cache-Treffer/Min.", fr: "Succès de cache/min" },
};

const DURATION: Record<string, Translation> = {
  "phút": { en: "{n} min", zh: "{n} 分钟", ja: "{n}分", ko: "{n}분", es: "{n} min", de: "{n} Min.", fr: "{n} min" },
  "giờ": { en: "{n} hours", zh: "{n} 小时", ja: "{n}時間", ko: "{n}시간", es: "{n} horas", de: "{n} Stunden", fr: "{n} heures" },
  "ngày": { en: "{n} days", zh: "{n} 天", ja: "{n}日", ko: "{n}일", es: "{n} días", de: "{n} Tage", fr: "{n} jours" },
  "tuần": { en: "{n} weeks", zh: "{n} 周", ja: "{n}週間", ko: "{n}주", es: "{n} semanas", de: "{n} Wochen", fr: "{n} semaines" },
};
const SINGULAR: Record<string, string> = {
  "{n} hours": "{n} hour", "{n} days": "{n} day", "{n} weeks": "{n} week",
  "{n} horas": "{n} hora", "{n} días": "{n} día", "{n} semanas": "{n} semana",
  "{n} Stunden": "{n} Stunde", "{n} Tage": "{n} Tag", "{n} Wochen": "{n} Woche",
  "{n} heures": "{n} heure", "{n} jours": "{n} jour", "{n} semaines": "{n} semaine",
};

/** Display text for a backend quota label. Unknown labels pass through. */
export function windowLabelText(label: string): string {
  const lang = currentLang();
  if (lang === "vi") return label;
  const exact = Object.prototype.hasOwnProperty.call(EXACT, label) ? EXACT[label] : undefined;
  if (exact) return exact[lang];
  // Prefixed or suffixed forms: "Codex Spark 5 giờ", "general Tuần", "14 ngày (us-east-1)".
  return label
    .replace(/(\d+) (phút|giờ|ngày|tuần)(?!\p{L})/gu, (_, n: string, unit: string) => {
      const text = DURATION[unit][lang];
      return (n === "1" ? SINGULAR[text] ?? text : text).replace("{n}", n);
    })
    .replace(/(^|\s)Tuần$/u, (_, space: string) => space + EXACT["Tuần"][lang]);
}
