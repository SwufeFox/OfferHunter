import assert from "node:assert/strict";
import { after, beforeEach, describe, it, mock } from "node:test";
import { resetLocalRateLimitStore } from "@/lib/security/rate-limit";
import { buildWorkspaceCookieHeader } from "@/lib/security/session";
import {
  deleteStore,
  projectBootstrapStore,
  projectOffersStore,
  readStore,
  writeStore,
  type ClientOfferHuntDatabase,
  type OfferHuntDatabase,
  type StoredOfferRecord,
} from "@/lib/storage/db";
import { applyStoreMutation, type StoreMutationResult } from "@/lib/store-mutations";
import type { DiscoveredOfferPackage, OfferHuntReport } from "@/lib/types";
import type { RawWebOffer } from "@/lib/tools/web-tools";

const CREATED_WORKSPACES: string[] = [];
const LARGE_THUMBNAIL = `data:image/jpeg;base64,${"A".repeat(24_000)}`;
const LARGE_HTML = `<!doctype html><html><body><main>${"<p>Tailored resume experience bullet</p>".repeat(80)}</main></body></html>`;
const LARGE_MARKDOWN = `# Alex Chen\n${"- Built distributed systems with TypeScript and Node.js\n".repeat(40)}`;

let mockWebOffers: RawWebOffer[] = [];
let mockUltraReport: OfferHuntReport | null = null;
let capturedHuntState: { report: OfferHuntReport | null } | null = null;

mock.module("@/lib/tools/web-tools", {
  namedExports: {
    searchInternetOffers: async () => ({
      offers: mockWebOffers,
      sourceSummary: "mock",
    }),
  },
});

mock.module("@/lib/programs/offer-hunter", {
  namedExports: {
    OFFER_HUNTER_SYSTEM: "mock-system",
    createOfferHuntTools: (state: { report: OfferHuntReport | null }) => {
      capturedHuntState = state;
      return [];
    },
    offerHunterProgram: async () => {
      if (capturedHuntState) {
        capturedHuntState.report = mockUltraReport;
      }
      return { turns: 2, text: "done" };
    },
  },
});

const { POST: huntPost } = await import("@/app/api/hunt/route");

function makeWid(suffix: string): string {
  const wid = `huntdelta${suffix.padStart(16, "0").slice(0, 16)}`;
  if (!CREATED_WORKSPACES.includes(wid)) CREATED_WORKSPACES.push(wid);
  return wid;
}

function cookieFor(wid: string): string {
  return buildWorkspaceCookieHeader({ workspaceId: wid, isNew: true })!.split(";")[0]!;
}

function makeHistoricalOffer(index: number): StoredOfferRecord {
  return {
    id: `hist-${index}`,
    company: `History Corp ${index}`,
    role: `Engineer ${index}`,
    location: "Shanghai",
    source: "Web",
    sourceKind: "posting",
    tier: "A",
    matchScore: 84,
    missingGaps: [],
    jdHighlights: ["TypeScript", "React", "Distributed Systems"],
    sourceUrl: `https://example.com/jobs/hist-${index}`,
    companyUrl: `https://hist-${index}.example.com`,
    aestheticDna: {
      vibe: "Clean",
      primaryColor: "#234061",
      secondaryColor: "#495d71",
      backgroundColor: "#ffffff",
      inkColor: "#192431",
      fontStyle: "sans",
      fontDetected: "Inter",
      copyTone: "direct",
      visualSignals: [],
      inspectedUrl: `https://hist-${index}.example.com`,
      liveInspected: true,
      website: {
        thumbnail: LARGE_THUMBNAIL,
        capturedAt: 1000 + index,
        headingColor: "#192431",
        alignment: "left",
        density: "regular",
        structure: "columns",
        radius: 8,
        headingWeight: 600,
        titleScale: 1.2,
        divider: "hairline",
      },
    },
    tailoredResume: {
      adaptationNotes: ["Note"],
      highlight: "Highlight",
      oneLineIntro: "Intro",
      projects: [],
      markdown: LARGE_MARKDOWN,
      html: LARGE_HTML,
    },
    outreach: {
      bossGreeting: "Hi",
      coldEmailSubject: "Application",
      coldEmailBody: "Hello",
      applyChannel: "Web",
    },
    packageReady: true,
    stage: "saved",
    notes: "",
    savedAt: 1000 + index,
    updatedAt: 1000 + index,
    huntQuery: "seed",
  };
}

function makeSeedDb(historicalCount: number): OfferHuntDatabase {
  return {
    profile: {
      name: "Alex Chen",
      contact: "alex@example.com",
      education: "B.S. Computer Science",
      avatarUrl: "",
      targetRoles: ["Backend Engineer"],
      links: [{ label: "GitHub", url: "https://github.com/alex" }],
      skills: ["TypeScript", "Node.js", "PostgreSQL"],
      experiences: [
        {
          id: "exp-1",
          company: "Starter Labs",
          role: "Backend Intern",
          period: "2025.06-2025.09",
          projectName: "Realtime Queue",
          situation: "High latency jobs",
          task: "Reduce tail latency",
          action: ["Built worker pool"],
          result: "Cut p99 by 40%",
          gaps: [],
        },
      ],
      facts: [],
      preferences: [],
      completeness: 75,
      missingSlots: [],
      updatedAt: 1000,
    },
    materials: [],
    dialog: [],
    generatedResumes: [],
    offers: Array.from({ length: historicalCount }, (_, idx) => makeHistoricalOffer(idx)),
    latestPlaybook: null,
  };
}

function makeDiscoveredPackage(
  company: string,
  role: string,
  opts: { isAlternate?: boolean } = {},
): DiscoveredOfferPackage {
  return {
    id: `pkg-${company.toLowerCase().replace(/\s+/g, "-")}`,
    company,
    role,
    location: "Beijing",
    source: "Web",
    sourceKind: "posting",
    sourceUrl: `https://jobs.example.com/${company.toLowerCase().replace(/\s+/g, "-")}`,
    companyUrl: `https://${company.toLowerCase().replace(/\s+/g, "-")}.example.com`,
    matchScore: 91,
    tier: "S",
    jdHighlights: ["TypeScript", "AI Agents"],
    missingGaps: [],
    ...(opts.isAlternate !== undefined ? { isAlternate: opts.isAlternate } : {}),
    aestheticDna: {
      vibe: "Modern",
      primaryColor: "#0b57d0",
      secondaryColor: "#1f1f1f",
      backgroundColor: "#ffffff",
      inkColor: "#111111",
      fontStyle: "sans",
      fontDetected: "Inter",
      copyTone: "concise",
      visualSignals: [],
      inspectedUrl: `https://${company.toLowerCase().replace(/\s+/g, "-")}.example.com`,
      liveInspected: true,
      website: {
        thumbnail: LARGE_THUMBNAIL,
        capturedAt: 2000,
        headingColor: "#111111",
        alignment: "left",
        density: "regular",
        structure: "columns",
        radius: 8,
        headingWeight: 600,
        titleScale: 1.2,
        divider: "hairline",
      },
    },
    tailoredResume: {
      adaptationNotes: ["Highlight systems"],
      highlight: "Distributed systems",
      oneLineIntro: "Systems engineer",
      projects: [],
      markdown: LARGE_MARKDOWN,
      html: LARGE_HTML,
    },
    outreach: {
      bossGreeting: "Hello",
      coldEmailSubject: "Backend Role",
      coldEmailBody: "Excited to apply",
      applyChannel: "Direct",
    },
  };
}

async function readResultSseEvent(res: Response): Promise<{
  rawData: string;
  byteLength: number;
  parsed: Record<string, unknown>;
}> {
  const text = await res.text();
  const blocks = text.split("\n\n").filter(Boolean);
  for (const block of blocks) {
    const lines = block.split("\n");
    const eventLine = lines.find((l) => l.startsWith("event: "));
    const dataLine = lines.find((l) => l.startsWith("data: "));
    if (eventLine === "event: result" && dataLine) {
      const rawData = dataLine.slice("data: ".length);
      return {
        rawData,
        byteLength: Buffer.byteLength(rawData, "utf8"),
        parsed: JSON.parse(rawData) as Record<string, unknown>,
      };
    }
  }
  throw new Error(`No SSE result event found in response:\n${text}`);
}

const origApiKey = process.env.OPENAI_API_KEY;
const origDeepseekKey = process.env.DEEPSEEK_API_KEY;
const origDefaultTier = process.env.OFFERHUNT_DEFAULT_TIER;
const origAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;

describe("POST /api/hunt incremental delta SSE payloads", () => {
  beforeEach(() => {
    resetLocalRateLimitStore();
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OFFERHUNT_AUTH_SECRET = "test-hunt-delta-signing-secret-32chars!";
    delete process.env.DEEPSEEK_API_KEY;
    mockWebOffers = [];
    mockUltraReport = null;
    capturedHuntState = null;
  });

  after(async () => {
    if (origApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = origApiKey;
    if (origDeepseekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = origDeepseekKey;
    if (origDefaultTier === undefined) delete process.env.OFFERHUNT_DEFAULT_TIER;
    else process.env.OFFERHUNT_DEFAULT_TIER = origDefaultTier;
    if (origAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = origAuthSecret;

    for (const wid of CREATED_WORKSPACES) {
      await deleteStore(wid).catch(() => undefined);
    }
  });

  it("Ultra SSE result omits report/summary/base64 thumbnails, includes body only for lead non-alternate offer, and stays constant from 1 to 50 saved offers", async () => {
    process.env.OFFERHUNT_DEFAULT_TIER = "ultra";
    const widSmall = makeWid("ultra1");
    const widLarge = makeWid("ultra50");
    await writeStore(widSmall, makeSeedDb(1));
    await writeStore(widLarge, makeSeedDb(50));

    // Include an existing duplicate update (History Corp 0 / Engineer 0), a primary new offer, and an alternate new offer.
    // Because Ultra unshifts new offers in loop order, the last unshifted offer ends up first in updatedDb.offers.
    // Put the alternate last so it lands at index 0, verifying lead selection picks the first non-alternate offer!
    mockUltraReport = {
      candidateSummary: {
        coreStrengths: ["TypeScript"],
        targetRoles: ["Backend Engineer"],
        searchQueriesUsed: ["Backend Engineer"],
      },
      discoveredOffers: [
        makeDiscoveredPackage("History Corp 0", "Engineer 0"),
        makeDiscoveredPackage("Alpha AI", "Backend Engineer", { isAlternate: false }),
        makeDiscoveredPackage("Beta Alternate", "Backend Engineer", { isAlternate: true }),
      ],
      batchPlaybook: {
        strategySummary: "Apply to Alpha AI first",
        dailyCadence: [],
        channelTactics: [],
        followUpRules: [],
        csvHeaders: [],
        csvRows: [],
      },
    };

    const resSmall = await huntPost(
      new Request("http://localhost:3000/api/hunt", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: cookieFor(widSmall) },
        body: JSON.stringify({ searchQuery: "Backend Engineer" }),
      }),
    );
    assert.equal(resSmall.status, 200);
    const eventSmall = await readResultSseEvent(resSmall);

    const resLarge = await huntPost(
      new Request("http://localhost:3000/api/hunt", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: cookieFor(widLarge) },
        body: JSON.stringify({ searchQuery: "Backend Engineer" }),
      }),
    );
    assert.equal(resLarge.status, 200);
    const eventLarge = await readResultSseEvent(resLarge);

    // 1. No unused report, no summary, no raw data:image/ thumbnails
    for (const ev of [eventSmall, eventLarge]) {
      assert.equal("report" in ev.parsed, false, "SSE result must not include report");
      assert.equal("summary" in ev.parsed, false, "SSE result must not include summary");
      assert.equal(
        ev.rawData.includes("data:image/"),
        false,
        "SSE result must not contain raw base64 data:image/ thumbnails",
      );
    }

    // 2. Payload byte size stays constant as history grows from 1 to 50 saved offers
    const sizeDelta = Math.abs(eventLarge.byteLength - eventSmall.byteLength);
    assert.ok(
      sizeDelta < 128,
      `Expected constant Ultra SSE payload size across 1 vs 50 saved offers, got ${eventSmall.byteLength}B vs ${eventLarge.byteLength}B`,
    );
    assert.ok(
      eventLarge.byteLength < 25_000,
      `Expected compact Ultra delta payload (<25KB), got ${eventLarge.byteLength}B`,
    );

    // 3. Lead non-alternate offer has detailLoaded: true with body; all other touched offers have detailLoaded: false
    const patchLarge = eventLarge.parsed.patch as {
      action: "hunt_results";
      upsertedOffers: Array<{
        id: string;
        company: string;
        isAlternate?: boolean;
        detailLoaded?: boolean;
        tailoredResume: { html: string; markdown: string };
        aestheticDna: { website?: { thumbnail: string } };
      }>;
      totalOffersCount: number;
      latestPlaybook: unknown;
    };
    assert.equal(patchLarge.action, "hunt_results");
    assert.equal(patchLarge.upsertedOffers.length, 3);
    assert.equal(patchLarge.totalOffersCount, 52);

    const betaAlt = patchLarge.upsertedOffers.find((o) => o.company === "Beta Alternate")!;
    const alphaLead = patchLarge.upsertedOffers.find((o) => o.company === "Alpha AI")!;
    const updatedHist = patchLarge.upsertedOffers.find((o) => o.company === "History Corp 0")!;

    assert.equal(alphaLead.detailLoaded, true);
    assert.ok(alphaLead.tailoredResume.html.length > 0);
    assert.ok(alphaLead.tailoredResume.markdown.length > 0);
    assert.ok(
      alphaLead.aestheticDna.website?.thumbnail.startsWith("/api/store?media=offer-thumbnail&id="),
    );

    assert.equal(betaAlt.detailLoaded, false);
    assert.equal(betaAlt.tailoredResume.html, "");
    assert.equal(betaAlt.tailoredResume.markdown, "");

    assert.equal(updatedHist.detailLoaded, false);
    assert.equal(updatedHist.tailoredResume.html, "");
    assert.equal(updatedHist.tailoredResume.markdown, "");

    // 4. Applying the patch to a hydrated client store matches the server's exact offers order & count
    const preDb = makeSeedDb(50);
    const boot = projectBootstrapStore(preDb);
    const offersSlice = projectOffersStore(preDb);
    const hydratedClient: ClientOfferHuntDatabase = {
      profile: boot.profile,
      materials: boot.materials,
      dialog: boot.dialog,
      generatedResumes: [],
      offers: offersSlice.offers,
      latestPlaybook: offersSlice.latestPlaybook,
      counts: offersSlice.counts,
    };
    const mergedClient = applyStoreMutation(hydratedClient, {
      patch: eventLarge.parsed.patch as StoreMutationResult["patch"],
      updatedAt: eventLarge.parsed.updatedAt as number,
    });
    const serverDb = await readStore(widLarge);
    assert.deepEqual(
      mergedClient.offers.map((o) => o.id),
      serverDb.offers.map((o) => o.id),
    );
    assert.equal(mergedClient.counts?.offers, serverDb.offers.length);
  });

  it("Free/Pro SSE result streams only fresh offers, keeps constant size from 1 to 50 saved offers, and handles duplicate-only hunts", async () => {
    process.env.OFFERHUNT_DEFAULT_TIER = "free";
    const widSmall = makeWid("free1");
    const widLarge = makeWid("free50");
    await writeStore(widSmall, makeSeedDb(1));
    await writeStore(widLarge, makeSeedDb(50));

    mockWebOffers = [
      {
        company: "Fresh Co 1",
        role: "Frontend Engineer",
        location: "Remote",
        source: "MockBoard",
        sourceKind: "posting",
        sourceUrl: "https://jobs.example.com/fresh-1",
        companyUrl: "https://fresh1.example.com",
        snippet: "Build fast UIs",
        tags: ["TypeScript", "React"],
      },
      {
        company: "Fresh Co 2",
        role: "Frontend Engineer",
        location: "Remote",
        source: "MockBoard",
        sourceKind: "posting",
        sourceUrl: "https://jobs.example.com/fresh-2",
        companyUrl: "https://fresh2.example.com",
        snippet: "Scale design systems",
        tags: ["TypeScript", "CSS"],
      },
    ];

    const resSmall = await huntPost(
      new Request("http://localhost:3000/api/hunt", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: cookieFor(widSmall) },
        body: JSON.stringify({ searchQuery: "Frontend Engineer" }),
      }),
    );
    assert.equal(resSmall.status, 200);
    const eventSmall = await readResultSseEvent(resSmall);

    const resLarge = await huntPost(
      new Request("http://localhost:3000/api/hunt", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: cookieFor(widLarge) },
        body: JSON.stringify({ searchQuery: "Frontend Engineer" }),
      }),
    );
    assert.equal(resLarge.status, 200);
    const eventLarge = await readResultSseEvent(resLarge);

    assert.equal("report" in eventSmall.parsed, false);
    assert.equal("summary" in eventSmall.parsed, false);
    assert.equal("report" in eventLarge.parsed, false);
    assert.equal("summary" in eventLarge.parsed, false);

    const sizeDelta = Math.abs(eventLarge.byteLength - eventSmall.byteLength);
    assert.ok(
      sizeDelta < 128,
      `Expected constant Free/Pro SSE payload size across 1 vs 50 saved offers, got ${eventSmall.byteLength}B vs ${eventLarge.byteLength}B`,
    );

    const patchLarge = eventLarge.parsed.patch as {
      action: "hunt_results";
      upsertedOffers: Array<{ id: string; company: string }>;
      totalOffersCount: number;
    };
    assert.equal(patchLarge.action, "hunt_results");
    assert.equal(patchLarge.upsertedOffers.length, 2);
    assert.equal(patchLarge.totalOffersCount, 52);

    // Run again with the exact same URLs -> duplicate-only hunt returns empty upsertedOffers & accurate totalOffersCount
    const resDup = await huntPost(
      new Request("http://localhost:3000/api/hunt", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: cookieFor(widLarge) },
        body: JSON.stringify({ searchQuery: "Frontend Engineer" }),
      }),
    );
    assert.equal(resDup.status, 200);
    const eventDup = await readResultSseEvent(resDup);
    const patchDup = eventDup.parsed.patch as {
      action: "hunt_results";
      upsertedOffers: Array<{ id: string }>;
      totalOffersCount: number;
    };
    assert.equal(patchDup.upsertedOffers.length, 0);
    assert.equal(patchDup.totalOffersCount, 52);
  });
});
