package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestSieveAndDedup(t *testing.T) {
	today := time.Now().Format("2006-01-02")
	items := []Item{
		{URL: "https://example.com/1", Company: "Acme", Role: "Backend Engineer", Location: "Bengaluru, India", Posted: today, Region: "india"},
		{URL: "https://example.com/2", Company: "acme", Role: "backend engineer", Location: "Bengaluru, India", Posted: today, Region: "india"}, // dup (case-insensitive)
		{URL: "https://example.com/3", Company: "Beta", Role: "AI Engineer", Location: "Remote", Posted: today, Region: "remote"},
		{URL: "https://example.com/4", Company: "Gamma", Role: "Staff Backend Engineer", Location: "Bengaluru, India", Posted: today, Region: "india"},
		{URL: "https://example.com/5", Company: "Delta", Role: "Marketing Manager", Location: "Remote", Posted: today, Region: "remote"},
		{URL: "https://example.com/6", Company: "Epsilon", Role: "Senior Backend Engineer", Location: "London", Posted: "2020-01-01", Region: "abroad"},
	}

	cands, excluded := sieveItems(items, true, true, []string{"go", "python"}, 10)
	if excluded != 3 {
		t.Fatalf("excluded = %d, want 3 (staff title, marketing title, low-score senior abroad)", excluded)
	}
	if len(cands) != 2 {
		t.Fatalf("len(cands) = %d, want 2 after dedup: %+v", len(cands), cands)
	}
	if cands[0].Company != "Acme" || cands[0].Role != "Backend Engineer" {
		t.Fatalf("first candidate = %q/%q, want Acme/Backend Engineer", cands[0].Company, cands[0].Role)
	}
	if cands[0].URL != "https://example.com/1" {
		t.Fatalf("dedup kept wrong URL %q", cands[0].URL)
	}
	if cands[0].PreScore != 66 {
		t.Fatalf("Acme preScore = %d, want 66 (28 backend + 26 india + 12 fresh)", cands[0].PreScore)
	}
	if cands[1].Company != "Beta" || cands[1].PreScore != 56 {
		t.Fatalf("second candidate = %+v, want Beta preScore 56", cands[1])
	}

	// candidateLimit truncates after dedup/order.
	limited, _ := sieveItems(items, true, true, nil, 1)
	if len(limited) != 1 || limited[0].Company != "Acme" {
		t.Fatalf("candidateLimit=1 returned %+v", limited)
	}
}

func TestSieveSkillTokenRoleBoost(t *testing.T) {
	today := time.Now().Format("2006-01-02")
	items := []Item{
		{URL: "https://example.com/k", Company: "Zeta", Role: "Kafka Platform Engineer", Location: "Pune, India", Posted: today, Region: "india"},
	}
	cands, _ := sieveItems(items, true, false, []string{"Kafka", "go"}, 10)
	if len(cands) != 1 {
		t.Fatalf("expected 1 candidate, got %+v", cands)
	}
	// 20 platform engineer + 10 Kafka role token + 26 India + 12 fresh
	if cands[0].PreScore != 68 {
		t.Fatalf("preScore = %d, want 68", cands[0].PreScore)
	}
}

func TestIsBlockedIP(t *testing.T) {
	blocked := []string{
		"127.0.0.1", "127.255.255.254", "::1", "0.0.0.0", "::",
		"10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.1.1",
		"169.254.169.254", "fe80::1", "fc00::1", "fd12:3456:789a::1",
		"::ffff:127.0.0.1", "::ffff:10.0.0.5", "::ffff:169.254.169.254",
	}
	for _, s := range blocked {
		if !isBlockedIP(net.ParseIP(s)) {
			t.Errorf("isBlockedIP(%s) = false, want true", s)
		}
	}
	if !isBlockedIP(nil) {
		t.Errorf("isBlockedIP(nil) = false, want true")
	}
	allowed := []string{
		"8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "192.167.1.1",
		"2606:4700:4700::1111", "2001:db8::1",
	}
	for _, s := range allowed {
		if isBlockedIP(net.ParseIP(s)) {
			t.Errorf("isBlockedIP(%s) = true, want false", s)
		}
	}
}

func TestValidateTargetURL(t *testing.T) {
	blocked := []string{
		"http://127.0.0.1:8080/job",
		"http://localhost/",
		"http://api.localhost/",
		"http://[::1]/",
		"http://10.0.0.1/",
		"http://172.16.5.4/",
		"http://192.168.0.10/",
		"http://169.254.169.254/latest/meta-data",
		"http://[fe80::1]/",
		"http://[fc00::1]/",
		"file:///etc/passwd",
		"ftp://example.com/job",
		"javascript:alert(1)",
	}
	for _, u := range blocked {
		if err := validateRawURL(u); err == nil {
			t.Errorf("validateRawURL(%q) = nil, want error", u)
		}
	}
	allowed := []string{
		"https://boards.greenhouse.io/acme/jobs/42",
		"https://jobs.lever.co/acme/abc-123",
		"https://jobs.ashbyhq.com/acme/xyz",
		"http://8.8.8.8/",
		"https://example.com/careers?id=1",
	}
	for _, u := range allowed {
		if err := validateRawURL(u); err != nil {
			t.Errorf("validateRawURL(%q) = %v, want nil", u, err)
		}
	}
}

func TestHTTPClientSSRFDialerAndRedirects(t *testing.T) {
	client := newHTTPClient()
	tr, ok := client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("transport is %T, want *http.Transport", client.Transport)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	for _, addr := range []string{
		"127.0.0.1:80", "10.0.0.1:80", "172.16.0.1:80", "192.168.1.1:80",
		"169.254.169.254:80", "[::1]:80", "[fe80::1]:80", "[fc00::1]:80",
	} {
		_, err := tr.DialContext(ctx, "tcp", addr)
		if err == nil {
			t.Errorf("DialContext(%s) succeeded, want SSRF block", addr)
			continue
		}
		if !strings.Contains(strings.ToLower(err.Error()), "blocked") {
			t.Errorf("DialContext(%s) error = %v, want blocked error", addr, err)
		}
	}

	// Redirect checks: up to 5 hops allowed, 6th blocked, blocked target host blocked.
	next, _ := http.NewRequest(http.MethodGet, "https://example.com/next", nil)
	via5 := []*http.Request{next, next, next, next, next}
	if err := client.CheckRedirect(next, via5); err != nil {
		t.Errorf("5 redirect hops rejected: %v", err)
	}
	via6 := append(append([]*http.Request{}, via5...), next)
	if err := client.CheckRedirect(next, via6); err == nil {
		t.Errorf("6 redirect hops allowed, want rejection")
	}
	badReq, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1/admin", nil)
	if err := client.CheckRedirect(badReq, via5); err == nil {
		t.Errorf("redirect to loopback allowed, want rejection")
	}
	metaReq, _ := http.NewRequest(http.MethodGet, "http://169.254.169.254/latest/meta-data", nil)
	if err := client.CheckRedirect(metaReq, via5); err == nil {
		t.Errorf("redirect to metadata IP allowed, want rejection")
	}
}

func TestResolveFetchTarget(t *testing.T) {
	tests := []struct {
		in   string
		want string
		kind fetchKind
	}{
		{
			"https://boards.greenhouse.io/acme/jobs/123456",
			"https://boards-api.greenhouse.io/v1/boards/acme/jobs/123456",
			fetchKindGreenhouse,
		},
		{
			"https://job-boards.greenhouse.io/acme/jobs/123456?gh_src=abc",
			"https://boards-api.greenhouse.io/v1/boards/acme/jobs/123456",
			fetchKindGreenhouse,
		},
		{
			"https://jobs.lever.co/acme/1234-abcd",
			"https://api.lever.co/v0/postings/acme/1234-abcd",
			fetchKindLever,
		},
		{
			"https://jobs.lever.co/acme/1234-abcd?lever-origin=applied",
			"https://api.lever.co/v0/postings/acme/1234-abcd",
			fetchKindLever,
		},
		{
			"https://jobs.ashbyhq.com/acme/1234-abcd",
			"https://jobs.ashbyhq.com/acme/1234-abcd",
			fetchKindHTML,
		},
		{
			"https://boards.greenhouse.io/acme",
			"https://boards.greenhouse.io/acme",
			fetchKindHTML,
		},
		{
			"https://example.com/careers/123",
			"https://example.com/careers/123",
			fetchKindHTML,
		},
	}
	for _, tc := range tests {
		got, kind := resolveFetchTarget(tc.in)
		if got != tc.want || kind != tc.kind {
			t.Errorf("resolveFetchTarget(%q) = (%q, %v), want (%q, %v)", tc.in, got, kind, tc.want, tc.kind)
		}
	}
}

func TestExtractGreenhouseAndLeverJSON(t *testing.T) {
	ghBody := []byte(`{"title":"Backend Engineer","content":"&lt;p&gt;We use Go and Kafka.&lt;/p&gt;","location":{"name":"Remote - India"}}`)
	title, text, loc := extractGreenhouseJSON(ghBody)
	if title != "Backend Engineer" || loc != "Remote - India" {
		t.Fatalf("greenhouse title/loc = %q/%q", title, loc)
	}
	if text != "We use Go and Kafka." {
		t.Fatalf("greenhouse text = %q", text)
	}

	leverBody := []byte(`{
		"text":"AI Engineer",
		"description":"<p>Build agents.</p>",
		"descriptionPlain":"Build agents with Python and LLMs.",
		"lists":[{"text":"Requirements","content":"<ul><li>Go</li><li>Kubernetes</li></ul>"}],
		"additionalPlain":"Hybrid",
		"categories":{"location":"Bengaluru"}
	}`)
	title, text, loc = extractLeverJSON(leverBody)
	if title != "AI Engineer" || loc != "Bengaluru" {
		t.Fatalf("lever title/loc = %q/%q", title, loc)
	}
	for _, want := range []string{"Build agents with Python and LLMs.", "Requirements:", "Go", "Kubernetes", "Hybrid"} {
		if !strings.Contains(text, want) {
			t.Errorf("lever text missing %q: %q", want, text)
		}
	}
	if strings.Contains(text, "<li>") || strings.Contains(text, "<p>") {
		t.Errorf("lever text still contains HTML tags: %q", text)
	}
}

func TestStripHTML(t *testing.T) {
	raw := `<html><head><style>.hidden{display:none}</style><script>var x = "job not found";</script></head>` +
		`<body><nav>Home Jobs About</nav><div><h1>Senior Go Engineer</h1>` +
		`<p>Build &amp; ship distributed systems.</p></div><footer>Copyright Acme</footer></body></html>`
	out := stripHTML(raw)
	for _, want := range []string{"Senior Go Engineer", "Build & ship distributed systems."} {
		if !strings.Contains(out, want) {
			t.Errorf("stripHTML missing %q: %q", want, out)
		}
	}
	for _, unwanted := range []string{"job not found", "Home Jobs", "Copyright", ".hidden", "display:none"} {
		if strings.Contains(out, unwanted) {
			t.Errorf("stripHTML kept %q: %q", unwanted, out)
		}
	}
}

func TestExtractJobTextJSONLDAndEmbedded(t *testing.T) {
	htmlLD := `<html><body><nav>Menu</nav><script type="application/ld+json">` +
		`{"@context":"https://schema.org","@type":"JobPosting","title":"Go Engineer","description":"<p>Requirements: 4+ years Go and Kafka.</p>"}` +
		`</script><p>Other page boilerplate</p></body></html>`
	txt := extractJobText(htmlLD)
	if !strings.Contains(txt, "Requirements: 4+ years Go and Kafka.") {
		t.Fatalf("JSON-LD extraction = %q", txt)
	}
	if strings.Contains(txt, "Menu") {
		t.Fatalf("JSON-LD extraction leaked nav: %q", txt)
	}

	htmlGraph := `<script type="application/ld+json">` +
		`{"@graph":[{"@type":"WebSite"},{"@type":"JobPosting","description":"<div>Build agents with Python.</div>"}]}` +
		`</script>`
	if got := extractJobText(htmlGraph); !strings.Contains(got, "Build agents with Python.") {
		t.Fatalf("@graph JSON-LD extraction = %q", got)
	}

	htmlEmbedded := `<html><body><script>window.__appData = {"job":{"descriptionHtml":"<p>Own the Go platform and Kubernetes clusters.</p>"}};</script></body></html>`
	if got := extractJobText(htmlEmbedded); !strings.Contains(got, "Own the Go platform and Kubernetes clusters.") {
		t.Fatalf("embedded JSON extraction = %q", got)
	}
}

func TestDeadDetection(t *testing.T) {
	if !isDeadStatus(404) || !isDeadStatus(410) {
		t.Fatalf("404/410 must be dead statuses")
	}
	for _, code := range []int{200, 301, 403, 429, 500} {
		if isDeadStatus(code) {
			t.Errorf("isDeadStatus(%d) = true, want false", code)
		}
	}
	for _, s := range []string{
		"Sorry, this position has been filled.",
		"This job is no longer accepting applications.",
		"Job Not Found",
		"This posting has expired",
	} {
		if !isDeadText(s) {
			t.Errorf("isDeadText(%q) = false, want true", s)
		}
	}
	for _, s := range []string{
		"We are hiring a backend engineer.",
		"Requirements: Go, Kafka and PostgreSQL.",
	} {
		if isDeadText(s) {
			t.Errorf("isDeadText(%q) = true, want false", s)
		}
	}
}

func TestJDScoring(t *testing.T) {
	skills := []string{"Go", "Python", "Kafka", "Kubernetes", "Postgres"}

	delta, matched := scoreJD("Requirements: strong Go, Python, Kafka and Kubernetes experience. Build distributed systems.", skills, false, false)
	if delta != 24 || len(matched) != 4 {
		t.Fatalf("basic scoreJD = (%d, %v), want (24, 4 matches)", delta, matched)
	}

	// Cap at +42 (7 skills).
	many := []string{"go", "python", "java", "rust", "kafka", "docker", "kubernetes", "react", "node", "typescript"}
	deltaCap, _ := scoreJD("We use go python java rust kafka docker kubernetes react node typescript.", many, false, false)
	if deltaCap != 42 {
		t.Fatalf("capped scoreJD = %d, want 42", deltaCap)
	}

	// Token boundary: "go" must not match google/mongo.
	deltaNo, _ := scoreJD("We are google engineers using mongo databases.", []string{"go"}, false, false)
	if deltaNo != 0 {
		t.Fatalf("boundary scoreJD = %d, want 0", deltaNo)
	}

	// Hidden senior experience walls penalized only for early-career candidates.
	for _, phrase := range []string{"8+ years", "10+ years", "12+ years"} {
		got, _ := scoreJD("Requirements: "+phrase+" of backend experience with Go.", []string{"go"}, false, true)
		if got != 6-25 {
			t.Errorf("early-career %q score = %d, want %d", phrase, got, 6-25)
		}
		gotNotEarly, _ := scoreJD("Requirements: "+phrase+" of backend experience with Go.", []string{"go"}, false, false)
		if gotNotEarly != 6 {
			t.Errorf("non-early-career %q score = %d, want 6", phrase, gotNotEarly)
		}
	}

	// Strict non-India clearance penalized only when preferIndia is true.
	clearText := "Requirements: Go. US citizen required. Security clearance needed. TS/SCI."
	deltaClear, _ := scoreJD(clearText, []string{"go"}, true, false)
	if deltaClear != 6-40 {
		t.Fatalf("preferIndia clearance score = %d, want %d", deltaClear, 6-40)
	}
	deltaClearOff, _ := scoreJD(clearText, []string{"go"}, false, false)
	if deltaClearOff != 6 {
		t.Fatalf("non-India clearance score = %d, want 6", deltaClearOff)
	}
}

func TestBuildExcerpt(t *testing.T) {
	long := "About the company. " + strings.Repeat("Great culture and benefits. ", 20) +
		"Requirements: " + strings.Repeat("Go Python Kafka Kubernetes distributed systems. ", 30)
	ex := buildExcerpt(long)
	if ex == "" {
		t.Fatal("empty excerpt")
	}
	if n := len([]rune(ex)); n > 920 {
		t.Fatalf("excerpt length = %d runes, want <= ~900", n)
	}
	if !strings.Contains(ex, "Requirements:") || !strings.Contains(ex, "Go Python Kafka") {
		t.Fatalf("excerpt not centered on requirements: %q", ex)
	}
	if got := buildExcerpt("  Short   requirements:\n\tGo  Kafka  "); got != "Short requirements: Go Kafka" {
		t.Fatalf("short excerpt normalization = %q", got)
	}
}

// ---------- fetchJobDescription with a fake HTTP transport ----------

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func fakeClient(status int, body string, inspect func(*http.Request)) *http.Client {
	return &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if inspect != nil {
				inspect(r)
			}
			return &http.Response{
				StatusCode: status,
				Status:     fmt.Sprintf("%d %s", status, http.StatusText(status)),
				Header:     make(http.Header),
				Body:       io.NopCloser(strings.NewReader(body)),
				Request:    r,
			}, nil
		}),
	}
}

func TestFetchJobDescriptionFastPaths(t *testing.T) {
	// Greenhouse URL rewrites to the JSON API and extracts description.
	ghClient := fakeClient(200, `{"title":"Backend Engineer","content":"&lt;p&gt;We use Go and Kafka.&lt;/p&gt;","location":{"name":"Bengaluru"}}`, func(r *http.Request) {
		if got := r.URL.String(); got != "https://boards-api.greenhouse.io/v1/boards/acme/jobs/42" {
			t.Errorf("greenhouse request URL = %q", got)
		}
		if !strings.Contains(r.Header.Get("User-Agent"), "job-filter-go") {
			t.Errorf("missing User-Agent header: %q", r.Header.Get("User-Agent"))
		}
	})
	res := fetchJobDescription(context.Background(), ghClient, newHostLimiterRegistry(), "https://boards.greenhouse.io/acme/jobs/42")
	if res.status != "jd" || !strings.Contains(res.text, "We use Go and Kafka.") {
		t.Fatalf("greenhouse fetch result = %+v", res)
	}

	// Lever URL rewrites to the postings API.
	leverClient := fakeClient(200, `{"text":"AI Engineer","descriptionPlain":"Build agents with Python and Go.","categories":{"location":"Remote"}}`, func(r *http.Request) {
		if got := r.URL.String(); got != "https://api.lever.co/v0/postings/acme/abc-123" {
			t.Errorf("lever request URL = %q", got)
		}
	})
	res = fetchJobDescription(context.Background(), leverClient, newHostLimiterRegistry(), "https://jobs.lever.co/acme/abc-123")
	if res.status != "jd" || !strings.Contains(res.text, "Build agents with Python and Go.") {
		t.Fatalf("lever fetch result = %+v", res)
	}

	// Ashby/HTML JSON-LD extraction.
	ashbyClient := fakeClient(200, `<html><body><nav>Menu</nav><script type="application/ld+json">{"@type":"JobPosting","description":"<p>Build distributed Go services and own Kubernetes infrastructure.</p>"}</script></body></html>`, nil)
	res = fetchJobDescription(context.Background(), ashbyClient, newHostLimiterRegistry(), "https://jobs.ashbyhq.com/acme/xyz")
	if res.status != "jd" || !strings.Contains(res.text, "Build distributed Go services") {
		t.Fatalf("ashby fetch result = %+v", res)
	}
}

func TestFetchJobDescriptionLiveness(t *testing.T) {
	// 404/410 are dead and dropped.
	for _, code := range []int{404, 410} {
		client := fakeClient(code, "Not Found", nil)
		res := fetchJobDescription(context.Background(), client, newHostLimiterRegistry(), "https://example.com/jobs/1")
		if res.status != "dead" {
			t.Errorf("status %d fetch = %q, want dead", code, res.status)
		}
	}

	// Explicit dead phrase in visible HTML text is dropped.
	deadPage := fakeClient(200, `<html><body><h1>Backend Engineer</h1><p>Sorry, this position has been filled.</p></body></html>`, nil)
	res := fetchJobDescription(context.Background(), deadPage, newHostLimiterRegistry(), "https://example.com/jobs/2")
	if res.status != "dead" {
		t.Fatalf("dead-phrase page = %q, want dead", res.status)
	}

	// Scripts containing dead phrases must not mark a live page dead.
	liveScript := fakeClient(200, `<html><body><script>var msg = "job not found";</script><div><h1>Backend Engineer</h1><p>We are hiring Go engineers to build distributed services and APIs.</p></div></body></html>`, nil)
	res = fetchJobDescription(context.Background(), liveScript, newHostLimiterRegistry(), "https://example.com/jobs/3")
	if res.status != "jd" || !strings.Contains(res.text, "hiring Go engineers") {
		t.Fatalf("live page with script template = %+v, want jd", res)
	}

	// WAF/blocked/5xx/timeout should not drop the job; keep as title_only.
	for _, code := range []int{403, 429, 500} {
		client := fakeClient(code, "<html><body>Access denied by WAF</body></html>", nil)
		res := fetchJobDescription(context.Background(), client, newHostLimiterRegistry(), "https://example.com/jobs/4")
		if res.status != "title_only" {
			t.Errorf("status %d fetch = %q, want title_only", code, res.status)
		}
	}
	emptyPage := fakeClient(200, "<html><body></body></html>", nil)
	if res := fetchJobDescription(context.Background(), emptyPage, newHostLimiterRegistry(), "https://example.com/jobs/5"); res.status != "title_only" {
		t.Errorf("empty page = %q, want title_only", res.status)
	}
	waf200 := fakeClient(200, `<html><head><title>Just a moment...</title></head><body><p>Enable JavaScript and cookies to continue</p><div id="challenge-platform"></div></body></html>`, nil)
	if res := fetchJobDescription(context.Background(), waf200, newHostLimiterRegistry(), "https://example.com/jobs/6"); res.status != "title_only" {
		t.Errorf("200 WAF challenge page = %q, want title_only", res.status)
	}

	// Loopback targets are never fetched (SSRF) and stay title_only.
	srvClient := fakeClient(200, "should not be reached", func(r *http.Request) {
		t.Errorf("unexpected fetch to %s", r.URL)
	})
	res = fetchJobDescription(context.Background(), srvClient, newHostLimiterRegistry(), "http://127.0.0.1:8080/job")
	if res.status != "title_only" {
		t.Fatalf("loopback fetch = %q, want title_only", res.status)
	}
}

func TestExtractMinYears(t *testing.T) {
	cases := []struct {
		name    string
		text    string
		want    float64
		wantOk  bool
	}{
		{"range", "Requirements: 3-5 years of backend experience in Go.", 3, true},
		{"plus", "Must have 4+ years of distributed systems experience.", 4, true},
		{"at_least", "At least 2 years of Python/Go experience.", 2, true},
		{"decimal", "Minimum 1.5 years of production backend experience.", 1.5, true},
		{"company_age_ignored", "We have 10 years in business and 20+ years of history serving customers. Looking for 1+ years of Go experience.", 1, true},
		{"only_company_age", "Founded 12 years ago, 12 years in business with 50 years of combined leadership.", 0, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := extractMinYears(tc.text)
			if ok != tc.wantOk || got != tc.want {
				t.Fatalf("extractMinYears(%q) = (%v, %v), want (%v, %v)", tc.text, got, ok, tc.want, tc.wantOk)
			}
		})
	}
}

func TestScoreJDWithExperience(t *testing.T) {
	// Candidate has 1.5 years of experience:
	// - min 4 years (> 1.5 + 1.5 = 3.0) => exclude
	// - min 2 years (> 1.5, <= 3.0) => penalised (-20), not excluded
	// - min 1 year (<= 1.5) => no penalty
	// - company age "10 years in business" => ignored
	skills := []string{"go"}
	_, _, min4, ok4, excl4 := scoreJDWithExperience("Requirements: 4+ years of Go experience.", skills, true, true, 1.5)
	if !ok4 || min4 != 4 || !excl4 {
		t.Fatalf("4+ years: got (min=%v, ok=%v, excl=%v), want (4, true, true)", min4, ok4, excl4)
	}

	delta2, _, min2, ok2, excl2 := scoreJDWithExperience("Requirements: 2-4 years of Go experience.", skills, true, true, 1.5)
	if !ok2 || min2 != 2 || excl2 {
		t.Fatalf("2-4 years: got (min=%v, ok=%v, excl=%v), want (2, true, false)", min2, ok2, excl2)
	}
	if delta2 != 6-20 {
		t.Fatalf("2-4 years delta = %d, want -14 (+6 Go, -20 experience penalty)", delta2)
	}

	delta1, _, min1, ok1, excl1 := scoreJDWithExperience("We have 10 years in business. Requirements: 1+ years of Go experience.", skills, true, true, 1.5)
	if !ok1 || min1 != 1 || excl1 || delta1 != 6 {
		t.Fatalf("1+ years with company age: got (delta=%d, min=%v, ok=%v, excl=%v), want (6, 1, true, false)", delta1, min1, ok1, excl1)
	}
}

func TestSieveGeoLockedRemoteAndWordBoundaryAndSeniorPenalty(t *testing.T) {
	today := time.Now().Format("2006-01-02")
	items := []Item{
		{URL: "https://example.com/1", Company: "GlobalCo", Role: "Backend Engineer", Location: "Remote", Posted: today, Region: "remote"},
		{URL: "https://example.com/2", Company: "USCo", Role: "Backend Engineer", Location: "Remote - US", Posted: today, Region: "remote"},
		{URL: "https://example.com/3", Company: "EUCo", Role: "Backend Engineer", Location: "Remote (EU)", Posted: today, Region: "abroad"},
		{URL: "https://example.com/4", Company: "GooCo", Role: "Google Workspace Engineer", Location: "Bengaluru, India", Posted: today, Region: "india"},
		{URL: "https://example.com/5", Company: "SrCo", Role: "Senior Backend Engineer", Location: "Bengaluru, India", Posted: today, Region: "india"},
	}

	cands, _ := sieveItems(items, true, true, []string{"go"}, 10)
	byComp := map[string]Candidate{}
	for _, c := range cands {
		byComp[c.Company] = c
	}

	if byComp["GlobalCo"].PreScore != 28+18+12 {
		t.Fatalf("GlobalCo preScore = %d, want 58", byComp["GlobalCo"].PreScore)
	}
	if byComp["USCo"].PreScore != 28-6+12 || byComp["USCo"].Region != "abroad" {
		t.Fatalf("USCo = %+v, want preScore=34 and region=abroad", byComp["USCo"])
	}
	if byComp["EUCo"].PreScore != 28-6+12 || byComp["EUCo"].Region != "abroad" {
		t.Fatalf("EUCo = %+v, want preScore=34 and region=abroad", byComp["EUCo"])
	}
	// "go" must NOT match "Google" in "Google Workspace Engineer" (26 India + 12 fresh = 38, no +10 skill bonus)
	if byComp["GooCo"].PreScore != 26+12 {
		t.Fatalf("GooCo preScore = %d, want 38 (no 'go' match on 'Google')", byComp["GooCo"].PreScore)
	}
	// Senior Backend Engineer in India: 28 backend + 26 India + 12 fresh - 30 senior = 36
	if byComp["SrCo"].PreScore != 28+26+12-30 {
		t.Fatalf("SrCo preScore = %d, want 36 (-30 senior penalty)", byComp["SrCo"].PreScore)
	}
}
