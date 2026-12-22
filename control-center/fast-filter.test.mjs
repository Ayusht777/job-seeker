import { describe, expect, test } from "bun:test";
import { buildFilterPrompt, preFilterPipelineJobs } from "./fast-filter.mjs";

describe("fast-filter A3-A5", () => {
  test("A3: buildFilterPrompt includes ~900 chars of JD excerpt and minYearsRequired", () => {
    const longJd = "Requirements: " + "Go Kafka PostgreSQL distributed systems ".repeat(30);
    const prompt = buildFilterPrompt("Candidate: 1.5 yrs Go", [
      {
        company: "Acme",
        role: "Backend Engineer",
        location: "Bengaluru, India",
        posted: "2026-12-16",
        minYearsRequired: 2,
        jdExcerpt: longJd,
      },
    ]);
    expect(prompt).toContain("min_yrs: 2");
    const jdLine = prompt.split("\n").find((l) => l.startsWith("0 | Acme"));
    expect(jdLine).toBeTruthy();
    const jdPart = jdLine.split(" | JD: ")[1];
    expect(jdPart.length).toBe(900);
  });

  test("A4: geo-locked remote gets no remote bonus and ranks as abroad", () => {
    const today = new Date().toISOString().slice(0, 10);
    const cand = { preferIndia: true, isEarlyCareer: true, skillTokens: new Set(["go"]) };
    const res = preFilterPipelineJobs(
      [
        { url: "https://example.com/1", company: "GlobalCo", role: "Backend Engineer", location: "Remote", region: "remote", posted: today },
        { url: "https://example.com/2", company: "USCo", role: "Backend Engineer", location: "Remote - US", region: "remote", posted: today },
        { url: "https://example.com/3", company: "EUCo", role: "Backend Engineer", location: "Remote (EU)", region: "abroad", posted: today },
      ],
      cand
    );
    const byComp = Object.fromEntries(res.candidates.map((c) => [c.company, c]));
    expect(byComp.GlobalCo.preScore).toBe(28 + 18 + 12);
    expect(byComp.USCo.preScore).toBe(28 - 6 + 12);
    expect(byComp.USCo.region).toBe("abroad");
    expect(byComp.EUCo.preScore).toBe(28 - 6 + 12);
    expect(byComp.EUCo.region).toBe("abroad");
  });

  test("A5: word-boundary skill matching and -30 senior penalty", () => {
    const today = new Date().toISOString().slice(0, 10);
    const cand = { preferIndia: true, isEarlyCareer: true, skillTokens: new Set(["go"]) };
    const res = preFilterPipelineJobs(
      [
        { url: "https://example.com/1", company: "GooCo", role: "Google Workspace Engineer", location: "Bengaluru, India", region: "india", posted: today },
        { url: "https://example.com/2", company: "GoCo", role: "Go Platform Engineer", location: "Bengaluru, India", region: "india", posted: today },
        { url: "https://example.com/3", company: "SrCo", role: "Senior Backend Engineer", location: "Bengaluru, India", region: "india", posted: today },
      ],
      cand
    );
    const byComp = Object.fromEntries(res.candidates.map((c) => [c.company, c]));
    // GooCo: 26 India + 12 fresh = 38 (no +10 from "go" matching "Google")
    expect(byComp.GooCo.preScore).toBe(38);
    // GoCo: 20 platform engineer + 10 "go" + 26 India + 12 fresh = 68
    expect(byComp.GoCo.preScore).toBe(68);
    // SrCo: 28 backend + 26 India + 12 fresh - 30 senior = 36
    expect(byComp.SrCo.preScore).toBe(36);
  });
});
