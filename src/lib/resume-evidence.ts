import type { OfferHuntDatabase } from "@/lib/storage/db";

// One row per sentence in the immutable generated Markdown. Store references only:
// deleting a material must not leave a second copy of its contents in a resume.
export type EvidenceSnapshot = string[][];

export const materialLimits = { builder: 3500, hunt: 4000 } as const;

export interface ResumeSentence {
  text: string;
  label: string;
  line: number;
  heading: boolean;
}

interface Source {
  key: string;
  category: string;
  title: string;
  excerpt: string;
  normalized: string;
  numbers: string[];
}

export interface SentenceEvidence extends ResumeSentence {
  matches: Source[];
  exact: boolean;
  missingNumbers: string[];
  missingResponsibilities: string[];
  unavailable: number;
}

export function resumeSentences(markdown: string): ResumeSentence[] {
  const sentences: ResumeSentence[] = [];
  markdown.split(/\r?\n/).forEach((raw, line) => {
    if (/^\s*##\s/.test(raw)) return;
    let content = raw
      .trim()
      .replace(/^(?:#{1,4}|>|[-*])\s+/, "")
      .replace(/\*\*/g, "");
    const label = content.match(
      /^(个人亮点|亮点|联系|链接|简介|学历|目标岗位|背景|我的职责|职责|行动|结果)\s*[：:·]\s*/,
    );
    if (label) content = content.slice(label[0].length);
    // Keep decimals, domains and Markdown URLs intact.
    const parts = content.split(/(?<=[。！？；!?])|(?<=[.;])\s+/u);
    for (const part of parts) {
      const text = part.trim();
      if (!text) continue;
      sentences.push({
        text,
        label: label?.[1] ?? "",
        line,
        heading: /^#|^\*\*[^*]+\*\*$/.test(raw.trim()),
      });
    }
  });
  return sentences;
}

function normalize(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function quantities(text: string) {
  return (
    text
      .match(
        /[+-]?\d+(?:\.\d+)?\s*(?:%|万|亿|千|倍|人|次|项|个|件|条|家|天|周|年|月|小时|分钟|毫秒|秒|ms\b|[kmgt]b\b)?/g,
      )
      ?.map((n) => n.trim().replace(/\s/g, "")) ?? []
  );
}

// Chinese bigrams and whole Latin words retain more context than isolated characters.
function terms(text: string) {
  const result = new Set<string>();
  for (const match of text.matchAll(/\p{Script=Han}+|[a-z][a-z0-9+#]*(?:\.[a-z]+)*/gu)) {
    const word = match[0];
    if (/^[a-z]/.test(word)) {
      if (word.length >= 2) result.add(word);
    } else {
      for (let i = 1; i < word.length; i++) result.add(word.slice(i - 1, i + 1));
    }
  }
  return result;
}

function sourceKey(id: string, text: string) {
  // A content fingerprint invalidates references when an experience is rewritten in place.
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return `${id}:${(hash >>> 0).toString(36)}`;
}

export function indexResumeSources(
  store: Pick<OfferHuntDatabase, "profile" | "dialog"> & {
    materials: Array<{ id: string; name: string; enabled: boolean; extractedText?: string }>;
  },
  materialLimit: number,
) {
  const sources = new Map<string, Source>();
  const postings = new Map<string, Source[]>();
  function add(id: string, category: string, title: string, value: string) {
    for (const chunk of value.split(/\r?\n|(?<=[。！？])|(?<=\.)\s+/)) {
      const text = chunk.trim();
      // PDF extraction can yield one continuous line. Keep context at chunk boundaries.
      for (let start = 0; start < text.length; start += 240) {
        const excerpt = text.slice(start, start + 320);
        const key = sourceKey(id, excerpt);
        if (!sources.has(key)) {
          const normalized = normalize(excerpt);
          const source = { key, category, title, excerpt, normalized, numbers: quantities(normalized) };
          sources.set(key, source);
          for (const word of terms(normalized)) {
            const list = postings.get(word);
            if (list) list.push(source);
            else postings.set(word, [source]);
          }
        }
        if (start + 320 >= text.length) break;
      }
    }
  }

  const { profile } = store;
  for (const item of store.materials) {
    if (item.enabled && item.extractedText) {
      add(`m:${item.id}`, "素材", item.name, item.extractedText.slice(0, materialLimit));
    }
  }
  for (const fact of profile.facts) add(`f:${fact.id}`, "问答", fact.question, fact.answer);
  for (const exp of profile.experiences) {
    const title = exp.projectName || exp.company || exp.role || "未命名经历";
    add(
      `e:${exp.id}`,
      "经历",
      title,
      [
        exp.projectName,
        exp.company,
        exp.role,
        exp.period,
        exp.situation,
        exp.task,
        ...exp.action,
        exp.result,
      ].join("\n"),
    );
  }
  add(
    "profile",
    "档案",
    "基本信息",
    [
      profile.name,
      profile.contact,
      profile.education,
      ...profile.targetRoles,
      ...profile.skills,
      ...profile.links.map((l) => l.url),
    ].join("\n"),
  );

  function lookup(sentence: ResumeSentence, saved?: string[]): SentenceEvidence {
    const claim = normalize(sentence.text).replace(/[。.!！?？;；]+$/, "");
    const numbers = [...new Set(quantities(claim))];
    const responsibilities = [...new Set(claim.match(/独立|主导|牵头|带领|全权|负责|首创/g) ?? [])];
    const words = terms(claim);
    const counts = new Map<Source, number>();
    const literal = (source: Source) =>
      Boolean(claim) &&
      source.normalized.includes(claim) &&
      numbers.every((n) => source.numbers.includes(n)) &&
      !/(?:没有|未曾|未|并非|不曾|不|无|非|从未)\s*$/.test(
        source.normalized.slice(0, source.normalized.indexOf(claim)),
      );
    let matches: Source[];
    if (saved) {
      matches = saved.flatMap((key) => sources.get(key) ?? []);
    } else {
      for (const word of words) {
        for (const source of postings.get(word) ?? []) counts.set(source, (counts.get(source) ?? 0) + 1);
      }
      // Names and contact fields may have no searchable words.
      if (words.size === 0 && claim) {
        for (const source of sources.values()) if (literal(source)) counts.set(source, 1);
      }
      const ranked: { source: Source; score: number }[] = [];
      for (const [source, hits] of counts) {
        const exact = literal(source);
        const coverage = hits / Math.max(1, words.size);
        if (!exact && (hits < 2 || coverage < 0.18)) continue;
        const score =
          (exact ? 2 : 0) + coverage + (numbers.some((n) => source.numbers.includes(n)) ? 0.15 : 0);
        ranked.push({ source, score });
      }
      matches = ranked
        .sort((a, b) => b.score - a.score)
        .slice(0, 4)
        .map((item) => item.source);
    }
    return {
      ...sentence,
      matches,
      exact: matches.some(literal),
      missingNumbers: numbers.filter((n) => !matches.some((source) => source.numbers.includes(n))),
      missingResponsibilities: responsibilities.filter(
        (word) => !matches.some((source) => source.normalized.includes(word)),
      ),
      unavailable: (saved?.length ?? 0) - (saved ? matches.length : 0),
    };
  }

  return {
    review(markdown: string, snapshot?: EvidenceSnapshot) {
      return resumeSentences(markdown).map((s, i) => lookup(s, snapshot?.[i]));
    },
    snapshot(markdown: string): EvidenceSnapshot {
      return resumeSentences(markdown).map((s) => lookup(s).matches.map((source) => source.key));
    },
  };
}
