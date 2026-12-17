export interface ProgressStepEvent {
  id: string;
  timestamp: number;
  status: "running" | "done" | "error";
  label: string;
  detail?: string;
  accentColor?: string;
  badge?: string;
}

export interface VerifiableLinkAudit {
  url: string;
  label: string;
  status: "reachable" | "unreachable" | "missing";
  httpStatus?: number;
  note: string;
}

export interface CritiqueDimension {
  key: string;
  label: string;
  score: number;
  commentary: string;
}

export interface CritiqueRedFlag {
  severity: "high" | "medium";
  quote: string;
  issue: string;
  fix: string;
}

export interface StarRewrite {
  projectName: string;
  contextLine: string;
  originalExcerpt: string;
  situation: string;
  task: string;
  action: string[];
  result: string;
  editorialNote: string;
}

export interface ResumeHeaderProposal {
  name: string;
  highlight: string;
  contact: string;
  targetRole: string;
  avatarUrl?: string;
  links: { label: string; url: string }[];
  oneLineIntro: string;
  education: string;
}

export interface ResumeCritiqueReport {
  tasteVerdict: string;
  overallScore: number;
  dimensions: CritiqueDimension[];
  verifiableLinks: VerifiableLinkAudit[];
  redFlags: CritiqueRedFlag[];
  starRewrites: StarRewrite[];
  headerProposal: ResumeHeaderProposal;
  openQuestions: string[];
  polishedResume: {
    markdown: string;
    html: string;
    latex: string;
  };
}

export type AestheticArchetype =
  | "dark-craft"
  | "vibrant-creator"
  | "warm-startup"
  | "editorial-serif"
  | "minimal-swiss";

export interface EmployerAestheticDNA {
  vibe: string;
  archetype?: AestheticArchetype;
  primaryColor: string;
  secondaryColor: string;
  backgroundColor: string;
  inkColor: string;
  fontStyle: "serif" | "sans" | "mono-editorial";
  fontDetected: string;
  copyTone: string;
  visualSignals: string[];
  inspectedUrl: string;
  liveInspected: boolean;
  website?: {
    capturedAt: number;
    headingColor: string;
    thumbnail: string;
    alignment: "left" | "center";
    density: "compact" | "regular" | "airy";
    structure: "columns" | "stack" | "panels";
    radius: number;
    headingWeight: number;
    titleScale: number;
    divider: "hairline" | "bold" | "none";
  };
}

export interface TailoredProject {
  title: string;
  contextLine: string;
  situation: string;
  task: string;
  action: string[];
  result: string;
}

export interface DiscoveredOfferPackage {
  id: string;
  company: string;
  companySize?: "早期创业" | "精品小厂" | "独角兽" | "大厂";
  role: string;
  location: string;
  salary?: string;
  sector?: string;
  region?: string;
  source: string;
  sourceKind?: "posting" | "lead";
  sourceUrl: string;
  companyUrl: string;
  matchScore: number;
  tier: "S" | "A" | "B";
  jdHighlights: string[];
  missingGaps: string[];
  aestheticDna: EmployerAestheticDNA;
  tailoredResume: {
    adaptationNotes: string[];
    highlight: string;
    oneLineIntro: string;
    projects: TailoredProject[];
    html: string;
    markdown: string;
  };
  outreach: {
    bossGreeting: string;
    coldEmailSubject: string;
    coldEmailBody: string;
    applyChannel: string;
    greetingSteps?: string[];
    applySteps?: string[];
  };
}

export interface BatchApplyPlaybook {
  strategySummary: string;
  dailyCadence: Array<{
    phase: string;
    timeWindow: string;
    action: string;
    targetVolume: string;
  }>;
  channelTactics: Array<{
    channel: string;
    whenToUse: string;
    automationTip: string;
    antiSpamRule: string;
  }>;
  followUpRules: string[];
  csvHeaders: string[];
  csvRows: string[][];
}

export interface OfferHuntReport {
  candidateSummary: {
    coreStrengths: string[];
    targetRoles: string[];
    searchQueriesUsed: string[];
  };
  discoveredOffers: DiscoveredOfferPackage[];
  batchPlaybook: BatchApplyPlaybook;
}

export interface RunSummary {
  turns: number;
  durationMs: number;
}
