// job-filter-go is the parallel JD pre-filter for the job search dashboard.
//
// Stage 1 sieves pending jobs by title/location/seniority and dedups by
// (company, role). Stage 2 fetches live job descriptions concurrently (24
// goroutines by default) with per-host rate limiting and SSRF protection,
// scores each description against the candidate's skill tokens and preferences,
// and emits a compact shortlist for the AI scoring pass.
//
// Stdlib only. It never submits applications; output is a curated shortlist
// for manual review / Fill form.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	defaultCandidateLimit = 120
	defaultFinalLimit     = 45
	defaultConcurrency    = 24
	maxConcurrency        = 64
	requestTimeout        = 6 * time.Second
	maxBodyBytes          = 512 * 1024
	hostMaxConcurrent     = 2
	hostMinSpacing        = 150 * time.Millisecond
	userAgent             = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 job-filter-go/1.0"
)

// ---------- Input / output types ----------

type Item struct {
	URL      string `json:"url"`
	Company  string `json:"company"`
	Role     string `json:"role"`
	Location string `json:"location"`
	Posted   string `json:"posted"`
	Region   string `json:"region"`
}

type Input struct {
	PreferIndia       bool     `json:"preferIndia"`
	IsEarlyCareer     bool     `json:"isEarlyCareer"`
	YearsOfExperience float64  `json:"yearsOfExperience"`
	SkillTokens       []string `json:"skillTokens"`
	CandidateLimit    int      `json:"candidateLimit"`
	FinalLimit        int      `json:"finalLimit"`
	Concurrency       int      `json:"concurrency"`
	Items             []Item   `json:"items"`
}

type Candidate struct {
	URL              string  `json:"url"`
	Company          string  `json:"company"`
	Role             string  `json:"role"`
	Location         string  `json:"location"`
	Posted           string  `json:"posted"`
	Region           string  `json:"region"`
	PreScore         int     `json:"preScore"`
	Score            int     `json:"score"`
	MinYearsRequired float64 `json:"minYearsRequired,omitempty"`
	FetchStatus      string  `json:"fetchStatus,omitempty"`
	JDExcerpt        string  `json:"jdExcerpt,omitempty"`
}

type ProgressEvent struct {
	Type  string `json:"type"`
	Done  int    `json:"done"`
	Total int    `json:"total"`
	Live  int    `json:"live"`
	Dead  int    `json:"dead"`
}

type ErrorEvent struct {
	Type  string `json:"type"`
	Error string `json:"error"`
}

type Result struct {
	Type       string      `json:"type"`
	Total      int         `json:"total"`
	Excluded   int         `json:"excluded"`
	Sieved     int         `json:"sieved"`
	Fetched    int         `json:"fetched"`
	Dead       int         `json:"dead"`
	DurationMs int64       `json:"durationMs"`
	Candidates []Candidate `json:"candidates"`
}

// ---------- Stage 1: title/location sieve ----------

var excludeTitleRe = regexp.MustCompile(`(?i)\b(staff|principal|distinguished|director|vice president|vp\b|chief\b|head of|engineering manager|product manager|project manager|program manager|account executive|sales|recruiter|talent|counsel|legal|attorney|payroll|accounting|finance manager|nurse|physician|ios\b|android\b|flutter|swift\b|embedded|firmware|silicon|fpga|asic|hardware engineer|mechanical|civil engineer|marketing|brand|ux designer|graphic designer)\b`)

var roleSignals = []struct {
	re  *regexp.Regexp
	pts int
}{
	{regexp.MustCompile(`(?i)\b(golang|go\s+engineer|go\s+developer|backend|back-end|back end|distributed systems|microservices)\b`), 28},
	{regexp.MustCompile(`(?i)\b(ai\s+agent|agentic|llm|ai\s+engineer|ai\s+infrastructure|mcp|ml\s+engineer|genai|generative ai)\b`), 26},
	{regexp.MustCompile(`(?i)\b(python|fastapi|software engineer|software developer|sde|platform engineer|systems engineer|api engineer)\b`), 20},
	{regexp.MustCompile(`(?i)\b(full[- ]stack|node\.?js|typescript|react|devops|cloud|kubernetes|infrastructure)\b`), 12},
	{regexp.MustCompile(`(?i)\b(intern|junior|associate|i\b|ii\b|early career|entry)\b`), 8},
}

var (
	indiaLocationRe = regexp.MustCompile(`(?i)\b(india|bengaluru|bangalore|hyderabad|pune|mumbai|delhi|ncr|gurgaon|gurugram|noida|chennai)\b`)
	remoteLocRe     = regexp.MustCompile(`(?i)\b(remote|anywhere|worldwide|distributed)\b`)
	geoLockedRe     = regexp.MustCompile(`(?i)\b(us|usa|u\.s\.|u\.s\.a\.|united states|north america|americas|latam|canada|uk|u\.k\.|united kingdom|england|london|eu|europe|emea|dach|nordics|anz|australia|sydney|melbourne|germany|berlin|munich|france|paris|spain|madrid|barcelona|netherlands|amsterdam|ireland|dublin|poland|portugal|italy|sweden|denmark|norway|finland|switzerland|zurich|austria|belgium|singapore|japan|tokyo|korea|china|brazil|mexico|argentina|colombia|israel|tel aviv|uae|dubai|south africa|new zealand|est|pst|cst|mst|cet|cest|bst|aest|us timezones?)\b`)
	seniorRoleRe    = regexp.MustCompile(`(?i)\b(senior|sr\.?|lead|iii|3)\b`)
)

var postedLayouts = []string{
	time.RFC3339,
	"2006-01-02T15:04:05Z0700",
	"2006-01-02 15:04:05",
	"2006-01-02",
	"2006/01/02",
	"Jan 2, 2006",
	"January 2, 2006",
	time.RFC1123,
	time.RFC822,
}

func parsePosted(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range postedLayouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// sieveItems implements the fast local title/location sieve and (company, role)
// lowercase dedup. It returns the selected candidates and the exclusion count.
func sieveItems(items []Item, preferIndia, isEarlyCareer bool, skillTokens []string, candidateLimit int) ([]Candidate, int) {
	if candidateLimit <= 0 {
		candidateLimit = defaultCandidateLimit
	}
	now := time.Now()
	scored := make([]Candidate, 0, len(items))
	excluded := 0

	for _, item := range items {
		role := strings.TrimSpace(item.Role)
		company := strings.TrimSpace(item.Company)
		loc := strings.TrimSpace(item.Location)
		rawURL := strings.TrimSpace(item.URL)
		if role == "" || rawURL == "" {
			continue
		}
		if excludeTitleRe.MatchString(role) {
			excluded++
			continue
		}

		score := 0
		for _, sig := range roleSignals {
			if sig.re.MatchString(role) {
				score += sig.pts
			}
		}
		if len(skillTokens) > 0 {
			lowRole := strings.ToLower(role)
			for _, rawTok := range skillTokens {
				tok := strings.ToLower(strings.TrimSpace(rawTok))
				if len([]rune(tok)) >= 2 && containsToken(lowRole, tok) {
					score += 10
					break
				}
			}
		}
		isIndia := item.Region == "india" || indiaLocationRe.MatchString(loc)
		isGeoLocked := geoLockedRe.MatchString(loc) && !indiaLocationRe.MatchString(loc)
		isGlobalRemote := !isGeoLocked && (item.Region == "remote" || remoteLocRe.MatchString(loc))
		region := item.Region
		if isGeoLocked {
			region = "abroad"
		}
		if preferIndia {
			if isIndia {
				score += 26
			} else if isGlobalRemote {
				score += 18
			} else {
				score -= 6
			}
		} else if isGlobalRemote {
			score += 12
		}
		if isEarlyCareer && seniorRoleRe.MatchString(role) {
			score -= 30
		}
		if strings.TrimSpace(item.Posted) != "" {
			if postedAt, ok := parsePosted(item.Posted); ok {
				days := now.Sub(postedAt).Hours() / 24
				switch {
				case days <= 7:
					score += 12
				case days <= 21:
					score += 6
				case days > 45:
					score -= 6
				}
			}
		}

		if score >= 12 {
			scored = append(scored, Candidate{
				URL:      rawURL,
				Company:  company,
				Role:     role,
				Location: loc,
				Posted:   strings.TrimSpace(item.Posted),
				Region:   region,
				PreScore: score,
				Score:    score,
			})
		} else {
			excluded++
		}
	}

	sort.SliceStable(scored, func(i, j int) bool {
		if scored[i].PreScore != scored[j].PreScore {
			return scored[i].PreScore > scored[j].PreScore
		}
		return scored[i].Posted > scored[j].Posted
	})

	unique := make([]Candidate, 0, candidateLimit)
	seen := make(map[string]struct{}, len(scored))
	for _, row := range scored {
		key := strings.ToLower(row.Company) + "|" + strings.ToLower(row.Role)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		unique = append(unique, row)
		if len(unique) >= candidateLimit {
			break
		}
	}
	return unique, excluded
}

// ---------- SSRF protection ----------

var blockedNets = func() []*net.IPNet {
	cidrs := []string{
		"127.0.0.0/8",    // IPv4 loopback
		"::1/128",        // IPv6 loopback
		"10.0.0.0/8",     // RFC1918 private
		"172.16.0.0/12",  // RFC1918 private
		"192.168.0.0/16", // RFC1918 private
		"169.254.0.0/16", // link-local / cloud metadata
		"fe80::/10",      // IPv6 link-local
		"fc00::/7",       // IPv6 unique local addresses
		"0.0.0.0/8",      // "this network"
		"::/128",         // IPv6 unspecified
	}
	out := make([]*net.IPNet, 0, len(cidrs))
	for _, c := range cidrs {
		_, network, err := net.ParseCIDR(c)
		if err != nil {
			panic(err)
		}
		out = append(out, network)
	}
	return out
}()

// isBlockedIP reports whether ip is in any SSRF-blocked range, including
// IPv4-mapped IPv6 forms.
func isBlockedIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	var norm net.IP
	if v4 := ip.To4(); v4 != nil {
		norm = v4
	} else if v6 := ip.To16(); v6 != nil {
		norm = v6
	} else {
		return true
	}
	for _, network := range blockedNets {
		if network.Contains(norm) {
			return true
		}
	}
	return false
}

func validateTargetURL(u *url.URL) error {
	if u == nil {
		return errors.New("missing url")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return fmt.Errorf("blocked scheme %q", u.Scheme)
	}
	host := strings.TrimSpace(u.Hostname())
	if host == "" {
		return errors.New("missing host")
	}
	low := strings.ToLower(strings.TrimSuffix(host, "."))
	if low == "localhost" || strings.HasSuffix(low, ".localhost") || low == "localhost.localdomain" {
		return fmt.Errorf("blocked host %q", host)
	}
	if ip := net.ParseIP(strings.Trim(host, "[]")); ip != nil && isBlockedIP(ip) {
		return fmt.Errorf("blocked address %q", host)
	}
	return nil
}

func validateRawURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return err
	}
	return validateTargetURL(u)
}

// safeControl runs at connect time on the resolved IP:port, blocking SSRF to
// loopback, private, link-local/metadata, and ULA addresses.
func safeControl(_ string, address string, _ syscall.RawConn) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		host = address
	}
	host = strings.Trim(host, "[]")
	if i := strings.IndexByte(host, '%'); i >= 0 {
		host = host[:i]
	}
	ip := net.ParseIP(host)
	if ip != nil {
		if isBlockedIP(ip) {
			return fmt.Errorf("blocked address %q", host)
		}
		return nil
	}
	ips, err := net.LookupIP(host)
	if err != nil {
		return err
	}
	for _, resolved := range ips {
		if isBlockedIP(resolved) {
			return fmt.Errorf("blocked resolved address %q", host)
		}
	}
	return nil
}

func newHTTPClient() *http.Client {
	dialer := &net.Dialer{
		Timeout:   4 * time.Second,
		KeepAlive: 30 * time.Second,
		Control:   safeControl,
	}
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          100,
		MaxIdleConnsPerHost:   8,
		IdleConnTimeout:       30 * time.Second,
		TLSHandshakeTimeout:   5 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
	return &http.Client{
		Transport: transport,
		Timeout:   requestTimeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 5 {
				return errors.New("stopped after 5 redirects")
			}
			return validateTargetURL(req.URL)
		},
	}
}

// ---------- Per-host rate limiter ----------

type hostLimiter struct {
	sem  chan struct{}
	mu   sync.Mutex
	last time.Time
}

func newHostLimiter() *hostLimiter {
	return &hostLimiter{sem: make(chan struct{}, hostMaxConcurrent)}
}

// acquire waits for one of the host's 2 concurrent slots and spaces request
// starts by at least hostMinSpacing. The returned function releases the slot.
func (h *hostLimiter) acquire(ctx context.Context) (func(), error) {
	select {
	case h.sem <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	release := func() { <-h.sem }

	h.mu.Lock()
	now := time.Now()
	next := h.last.Add(hostMinSpacing)
	if next.Before(now) {
		next = now
	}
	h.last = next
	wait := next.Sub(now)
	h.mu.Unlock()

	if wait > 0 {
		timer := time.NewTimer(wait)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			release()
			return nil, ctx.Err()
		}
	}
	return release, nil
}

type hostLimiterRegistry struct {
	mu sync.Mutex
	m  map[string]*hostLimiter
}

func newHostLimiterRegistry() *hostLimiterRegistry {
	return &hostLimiterRegistry{m: make(map[string]*hostLimiter)}
}

func (r *hostLimiterRegistry) forHost(host string) *hostLimiter {
	host = strings.ToLower(host)
	r.mu.Lock()
	defer r.mu.Unlock()
	h := r.m[host]
	if h == nil {
		h = newHostLimiter()
		r.m[host] = h
	}
	return h
}

// ---------- ATS fast paths ----------

type fetchKind int

const (
	fetchKindHTML fetchKind = iota
	fetchKindGreenhouse
	fetchKindLever
)

func splitPath(p string) []string {
	raw := strings.Split(strings.Trim(p, "/"), "/")
	parts := make([]string, 0, len(raw))
	for _, part := range raw {
		if part != "" {
			parts = append(parts, part)
		}
	}
	return parts
}

// resolveFetchTarget rewrites Greenhouse and Lever job URLs to their public
// JSON APIs before any HTML scraping. Ashby and other boards stay HTML (the
// HTML extractor also handles JSON-LD and embedded description JSON).
func resolveFetchTarget(raw string) (string, fetchKind) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return raw, fetchKindHTML
	}
	host := strings.ToLower(u.Hostname())
	parts := splitPath(u.Path)
	switch host {
	case "boards.greenhouse.io", "job-boards.greenhouse.io":
		for i := 0; i+2 < len(parts); i++ {
			if strings.EqualFold(parts[i+1], "jobs") {
				board := parts[i]
				id := parts[i+2]
				if board != "" && id != "" {
					return "https://boards-api.greenhouse.io/v1/boards/" + url.PathEscape(board) + "/jobs/" + url.PathEscape(id), fetchKindGreenhouse
				}
			}
		}
	case "jobs.lever.co":
		if len(parts) >= 2 && parts[0] != "" && parts[1] != "" {
			return "https://api.lever.co/v0/postings/" + url.PathEscape(parts[0]) + "/" + url.PathEscape(parts[1]), fetchKindLever
		}
	}
	return raw, fetchKindHTML
}

func cleanHTMLFragment(s string) string {
	if strings.TrimSpace(s) == "" {
		return ""
	}
	if strings.Contains(s, "&lt;") || strings.Contains(s, "&gt;") {
		s = html.UnescapeString(s)
	}
	return stripHTML(s)
}

func extractGreenhouseJSON(body []byte) (title, text, location string) {
	var payload struct {
		Title    string `json:"title"`
		Content  string `json:"content"`
		Location struct {
			Name string `json:"name"`
		} `json:"location"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", "", ""
	}
	title = strings.TrimSpace(payload.Title)
	location = strings.TrimSpace(payload.Location.Name)
	text = cleanHTMLFragment(payload.Content)
	if strings.TrimSpace(payload.Error) != "" && text == "" {
		return title, "", location
	}
	return title, text, location
}

func extractLeverJSON(body []byte) (title, text, location string) {
	var payload struct {
		Text             string `json:"text"`
		Description      string `json:"description"`
		DescriptionPlain string `json:"descriptionPlain"`
		Additional       string `json:"additional"`
		AdditionalPlain  string `json:"additionalPlain"`
		Lists            []struct {
			Text    string `json:"text"`
			Content string `json:"content"`
		} `json:"lists"`
		Categories struct {
			Location string `json:"location"`
			Team     string `json:"team"`
		} `json:"categories"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", "", ""
	}
	title = strings.TrimSpace(payload.Text)
	location = strings.TrimSpace(payload.Categories.Location)

	parts := make([]string, 0, 4+len(payload.Lists))
	if plain := strings.TrimSpace(payload.DescriptionPlain); plain != "" {
		parts = append(parts, plain)
	} else if t := cleanHTMLFragment(payload.Description); t != "" {
		parts = append(parts, t)
	}
	for _, list := range payload.Lists {
		head := strings.TrimSpace(list.Text)
		content := cleanHTMLFragment(list.Content)
		switch {
		case head != "" && content != "":
			parts = append(parts, head+":\n"+content)
		case content != "":
			parts = append(parts, content)
		case head != "":
			parts = append(parts, head)
		}
	}
	if plain := strings.TrimSpace(payload.AdditionalPlain); plain != "" {
		parts = append(parts, plain)
	} else if t := cleanHTMLFragment(payload.Additional); t != "" {
		parts = append(parts, t)
	}
	text = strings.TrimSpace(strings.Join(parts, "\n\n"))
	return title, text, location
}

// ---------- HTML extraction ----------

var (
	htmlCommentRe  = regexp.MustCompile(`(?s)<!--.*?-->`)
	jsonLdRe       = regexp.MustCompile(`(?is)<script[^>]*type\s*=\s*("application/ld\+json"|'application/ld\+json'|application/ld\+json)[^>]*>(.*?)</script\s*>`)
	embeddedDescRe = regexp.MustCompile(`(?is)"(descriptionHtml|descriptionPlain|jobDescription|content)"\s*:\s*("([^"\\]|\\.)*")`)
)

var skipHTMLTags = map[string]bool{
	"script": true, "style": true, "noscript": true, "svg": true,
	"nav": true, "footer": true, "form": true, "iframe": true, "template": true,
}

var blockHTMLTags = map[string]bool{
	"address": true, "article": true, "aside": true, "blockquote": true,
	"br": true, "dd": true, "div": true, "dl": true, "dt": true,
	"fieldset": true, "figcaption": true, "figure": true, "footer": true,
	"h1": true, "h2": true, "h3": true, "h4": true, "h5": true, "h6": true,
	"header": true, "hr": true, "li": true, "main": true, "ol": true,
	"p": true, "pre": true, "section": true, "table": true, "tbody": true,
	"td": true, "tfoot": true, "th": true, "thead": true, "tr": true, "ul": true,
}

// stripHTML removes comments, script/style/nav/footer and other non-content
// elements, strips tags with a small state machine, unescapes entities, and
// normalizes whitespace. Stdlib only.
func stripHTML(s string) string {
	if strings.TrimSpace(s) == "" {
		return ""
	}
	s = htmlCommentRe.ReplaceAllString(s, " ")
	lower := strings.ToLower(s)
	var b strings.Builder
	b.Grow(len(s))
	i := 0
	for i < len(s) {
		if s[i] != '<' {
			b.WriteByte(s[i])
			i++
			continue
		}
		j := strings.IndexByte(s[i:], '>')
		if j < 0 {
			break
		}
		tagContent := s[i+1 : i+j]
		i += j + 1
		t := strings.TrimSpace(tagContent)
		if t == "" {
			b.WriteByte(' ')
			continue
		}
		if strings.HasPrefix(t, "!") || strings.HasPrefix(t, "?") {
			continue
		}
		closing := strings.HasPrefix(t, "/")
		if closing {
			t = strings.TrimSpace(t[1:])
		}
		nameEnd := 0
		for nameEnd < len(t) {
			c := t[nameEnd]
			if c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '/' || c == '>' {
				break
			}
			nameEnd++
		}
		name := strings.ToLower(t[:nameEnd])
		if name == "" {
			b.WriteByte(' ')
			continue
		}
		selfClosing := strings.HasSuffix(t, "/")
		if !closing && !selfClosing && skipHTMLTags[name] {
			closeToken := "</" + name
			if k := strings.Index(lower[i:], closeToken); k >= 0 {
				rest := lower[i+k:]
				if e := strings.IndexByte(rest, '>'); e >= 0 {
					i += k + e + 1
				} else {
					i = len(s)
				}
			} else {
				i = len(s)
			}
			b.WriteByte('\n')
			continue
		}
		if blockHTMLTags[name] {
			b.WriteByte('\n')
		} else {
			b.WriteByte(' ')
		}
	}

	out := html.UnescapeString(b.String())
	out = strings.ReplaceAll(out, "\u00a0", " ")
	out = strings.ReplaceAll(out, "\r\n", "\n")
	out = strings.ReplaceAll(out, "\r", "\n")
	lines := strings.Split(out, "\n")
	clean := make([]string, 0, len(lines))
	for _, line := range lines {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		clean = append(clean, strings.Join(fields, " "))
	}
	return strings.TrimSpace(strings.Join(clean, "\n"))
}

func hasJobPostingType(v any) bool {
	switch t := v.(type) {
	case string:
		return strings.EqualFold(strings.TrimSpace(t), "JobPosting")
	case []any:
		for _, x := range t {
			if hasJobPostingType(x) {
				return true
			}
		}
	}
	return false
}

func findJobPostingDescription(v any) (string, bool) {
	switch t := v.(type) {
	case map[string]any:
		if hasJobPostingType(t["@type"]) {
			if d, ok := t["description"].(string); ok && strings.TrimSpace(d) != "" {
				return d, true
			}
		}
		for _, key := range []string{"@graph", "mainEntity", "itemListElement", "hasPart", "about"} {
			if child, ok := t[key]; ok {
				if d, ok := findJobPostingDescription(child); ok {
					return d, true
				}
			}
		}
		for _, child := range t {
			switch child.(type) {
			case map[string]any, []any:
				if d, ok := findJobPostingDescription(child); ok {
					return d, true
				}
			}
		}
	case []any:
		for _, child := range t {
			if d, ok := findJobPostingDescription(child); ok {
				return d, true
			}
		}
	}
	return "", false
}

func extractJSONLDDescription(htmlText string) (string, bool) {
	matches := jsonLdRe.FindAllStringSubmatch(htmlText, -1)
	for _, m := range matches {
		if len(m) < 3 {
			continue
		}
		raw := strings.TrimSpace(m[2])
		if raw == "" {
			continue
		}
		var v any
		if err := json.Unmarshal([]byte(raw), &v); err != nil {
			if err2 := json.Unmarshal([]byte(html.UnescapeString(raw)), &v); err2 != nil {
				continue
			}
		}
		if desc, ok := findJobPostingDescription(v); ok && strings.TrimSpace(desc) != "" {
			return desc, true
		}
	}
	return "", false
}

func extractEmbeddedJSONDescription(htmlText string) (string, bool) {
	matches := embeddedDescRe.FindAllStringSubmatch(htmlText, -1)
	best := ""
	for _, m := range matches {
		if len(m) < 3 {
			continue
		}
		var raw string
		if err := json.Unmarshal([]byte(m[2]), &raw); err != nil {
			continue
		}
		txt := cleanHTMLFragment(raw)
		if len(txt) > len(best) {
			best = txt
		}
	}
	if len([]rune(best)) >= 40 {
		return best, true
	}
	return "", false
}

// extractJobText prefers json+ld JobPosting description, then embedded JSON
// descriptions (Ashby), else falls back to stripping the HTML page.
func extractJobText(htmlText string) string {
	if desc, ok := extractJSONLDDescription(htmlText); ok {
		if txt := cleanHTMLFragment(desc); txt != "" {
			return txt
		}
	}
	if desc, ok := extractEmbeddedJSONDescription(htmlText); ok {
		return desc
	}
	return stripHTML(htmlText)
}

// ---------- Liveness and JD scoring ----------

var deadPhrases = []string{
	"no longer accepting applications",
	"job not found",
	"position has been filled",
	"posting has expired",
}

func isDeadStatus(code int) bool {
	return code == http.StatusNotFound || code == http.StatusGone
}

func isDeadText(s string) bool {
	low := strings.ToLower(s)
	for _, p := range deadPhrases {
		if strings.Contains(low, p) {
			return true
		}
	}
	return false
}

var (
	yearsWallRe        = regexp.MustCompile(`(?i)(\b(8|9|10|11|12)\s*\+\s*years?\b|\b(8|9|10|11|12)\s+years?\b|\b(at least|minimum|min\.?)\s+(8|9|10|11|12)\+?\s+years?\b)`)
	yearsRangeRe       = regexp.MustCompile(`(?i)\b(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\b`)
	yearsPlusOrQualRe  = regexp.MustCompile(`(?i)(?:\b(?:at\s+least|minimum(?:\s+of)?|min\.?|requires?|requiring)\s+)?(\d+(?:\.\d+)?)\s*\+\s*(?:years?|yrs?)\b|\b(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+(\d+(?:\.\d+)?)\s+(?:years?|yrs?)\b|\b(\d+(?:\.\d+)?)\s+(?:years?|yrs?)\s+(?:of\s+)?(?:[a-z/,&-]+\s+){0,4}(?:experience|background|expertise|proficiency|hands-on|working|building|developing)\b`)
	companyAgePhraseRe = regexp.MustCompile(`(?i)\b(?:in\s+business|of\s+business|in\s+operation|of\s+history|track\s+record|since\s+\d{4}|years?\s+ago|years?\s+old|celebrating|established|serving\s+(?:customers|clients)|helping\s+companies|market\s+leader|industry\s+leader|of\s+excellence|vesting)\b`)
	expIntentPhraseRe  = regexp.MustCompile(`(?i)\b(?:experience|qualifications?|requirements?|must\s+have|you\s+(?:have|bring)|candidate)\b`)
	clearanceRe        = regexp.MustCompile(`(?i)(u\.?s\.?\s+citizen(ship)?\s+(is\s+)?required|must\s+be\s+(a\s+)?u\.?s\.?\s+citizen|security\s+clearance|ts\s*/\s*sci)`)
	requirementsRe     = regexp.MustCompile(`(?i)(requirements|qualifications|what you('|’)?ll (need|do|bring)|must[- ]have|responsibilities|about (the )?role|you will|skills|experience|tech stack|technologies)`)
	blockedPageRe      = regexp.MustCompile(`(?i)(just a moment\.\.\.|attention required!|access denied|enable javascript and cookies to continue|verify you are human|please log in to continue|sign in to continue|login required)`)
)

func hasCompanyAgeContext(text string, start, end int) bool {
	winStart := start - 40
	if winStart < 0 {
		winStart = 0
	}
	winEnd := end + 50
	if winEnd > len(text) {
		winEnd = len(text)
	}
	window := text[winStart:winEnd]
	return companyAgePhraseRe.MatchString(window) && !expIntentPhraseRe.MatchString(window)
}

// extractMinYears extracts the minimum years of experience required from a JD,
// ignoring company-age phrases such as "10 years in business".
func extractMinYears(text string) (float64, bool) {
	if strings.TrimSpace(text) == "" {
		return 0, false
	}
	best := 0.0
	found := false
	consider := func(raw string, start, end int) {
		if raw == "" || hasCompanyAgeContext(text, start, end) {
			return
		}
		v, err := strconv.ParseFloat(raw, 64)
		if err != nil || v <= 0 || v > 25 {
			return
		}
		if !found || v > best {
			best = v
			found = true
		}
	}
	rangeSpans := yearsRangeRe.FindAllStringSubmatchIndex(text, -1)
	for _, m := range rangeSpans {
		consider(text[m[2]:m[3]], m[0], m[1])
	}
	inRangeSpan := func(pos int) bool {
		for _, r := range rangeSpans {
			if pos >= r[0] && pos < r[1] {
				return true
			}
		}
		return false
	}
	for _, m := range yearsPlusOrQualRe.FindAllStringSubmatchIndex(text, -1) {
		for g := 2; g < len(m); g += 2 {
			if m[g] >= 0 && m[g+1] > m[g] {
				if !inRangeSpan(m[g]) {
					consider(text[m[g]:m[g+1]], m[0], m[1])
				}
				break
			}
		}
	}
	return best, found
}

// looksBlockedOrLogin detects 200-status WAF challenge or login pages so they
// are kept as title_only instead of being mistaken for a JD (or dropped).
func looksBlockedOrLogin(rawHTML, extracted string) bool {
	head := extracted
	if len(head) > 2000 {
		head = head[:2000]
	}
	if blockedPageRe.MatchString(head) {
		return true
	}
	sample := rawHTML
	if len(sample) > 16384 {
		sample = sample[:16384]
	}
	low := strings.ToLower(sample)
	return strings.Contains(low, "cf-chl") || strings.Contains(low, "challenge-platform") || strings.Contains(low, "captcha-delivery")
}

func isWordByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')
}

// containsToken finds token in text only when it is not embedded inside a
// larger alphanumeric word (so "go" matches "Go," but not "google"/"mongo").
func containsToken(text, token string) bool {
	if token == "" || len(token) > len(text) {
		return false
	}
	start := 0
	for {
		idx := strings.Index(text[start:], token)
		if idx < 0 {
			return false
		}
		pos := start + idx
		end := pos + len(token)
		beforeOK := pos == 0 || !isWordByte(text[pos-1])
		afterOK := end >= len(text) || !isWordByte(text[end])
		if beforeOK && afterOK {
			return true
		}
		start = pos + 1
		if start >= len(text) {
			return false
		}
	}
}

// scoreJD returns the JD adjustment and the distinct matched skill tokens.
// Skills add +6 each up to +42 (7 skills). Hidden senior experience walls and
// strict non-India clearance requirements are penalized.
func scoreJD(text string, skillTokens []string, preferIndia, isEarlyCareer bool) (int, []string) {
	delta, matched, _, _, _ := scoreJDWithExperience(text, skillTokens, preferIndia, isEarlyCareer, 0)
	return delta, matched
}

// scoreJDWithExperience scores a JD, compares extracted minimum years against
// yearsOfExperience (when > 0), and flags exclusion when minYears > years + 1.5.
func scoreJDWithExperience(text string, skillTokens []string, preferIndia, isEarlyCareer bool, yearsOfExperience float64) (delta int, matched []string, minYears float64, hasMinYears bool, exclude bool) {
	low := strings.ToLower(text)
	seen := make(map[string]bool, len(skillTokens))
	matched = make([]string, 0, 7)
	for _, raw := range skillTokens {
		tok := strings.ToLower(strings.TrimSpace(raw))
		if tok == "" || len([]rune(tok)) < 2 || seen[tok] {
			continue
		}
		seen[tok] = true
		if containsToken(low, tok) {
			matched = append(matched, tok)
			if len(matched) >= 7 {
				break
			}
		}
	}
	delta += 6 * len(matched)
	minYears, hasMinYears = extractMinYears(text)
	if yearsOfExperience > 0 && hasMinYears {
		if minYears > yearsOfExperience+1.5 {
			exclude = true
		} else if minYears > yearsOfExperience {
			delta -= 20
		}
	} else if isEarlyCareer && yearsWallRe.MatchString(text) {
		delta -= 25
	}
	if preferIndia && clearanceRe.MatchString(text) {
		delta -= 40
	}
	return delta, matched, minYears, hasMinYears, exclude
}

// buildExcerpt returns a compact ~900-rune snippet centered on requirements or
// stack lines.
func buildExcerpt(text string) string {
	norm := strings.Join(strings.Fields(text), " ")
	if norm == "" {
		return ""
	}
	runes := []rune(norm)
	const maxRunes = 900
	if len(runes) <= maxRunes {
		return norm
	}
	low := strings.ToLower(norm)
	startByte := 0
	if loc := requirementsRe.FindStringIndex(low); loc != nil {
		startByte = loc[0] - 40
	}
	if startByte < 0 {
		startByte = 0
	}
	if startByte > len(norm) {
		startByte = len(norm)
	}
	for startByte > 0 && startByte < len(norm) && !utf8.RuneStart(norm[startByte]) {
		startByte--
	}
	startRune := len([]rune(norm[:startByte]))
	if startRune+maxRunes > len(runes) {
		startRune = len(runes) - maxRunes
	}
	if startRune < 0 {
		startRune = 0
	}
	chunk := strings.TrimSpace(string(runes[startRune : startRune+maxRunes]))
	if startRune > 0 {
		chunk = "… " + chunk
	}
	if startRune+maxRunes < len(runes) {
		chunk = chunk + " …"
	}
	return chunk
}

// ---------- Live fetch ----------

type fetchResult struct {
	status   string // "jd", "title_only", "dead"
	text     string
	title    string
	location string
}

func fetchJobDescription(ctx context.Context, client *http.Client, limiters *hostLimiterRegistry, rawURL string) fetchResult {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return fetchResult{status: "title_only"}
	}
	if err := validateRawURL(rawURL); err != nil {
		return fetchResult{status: "title_only"}
	}
	targetURL, kind := resolveFetchTarget(rawURL)
	if err := validateRawURL(targetURL); err != nil {
		return fetchResult{status: "title_only"}
	}
	parsed, err := url.Parse(targetURL)
	if err != nil {
		return fetchResult{status: "title_only"}
	}

	reqCtx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	release, err := limiters.forHost(parsed.Hostname()).acquire(reqCtx)
	if err != nil {
		return fetchResult{status: "title_only"}
	}
	defer release()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, targetURL, nil)
	if err != nil {
		return fetchResult{status: "title_only"}
	}
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", "text/html,application/json,application/xhtml+xml;q=0.9,*/*;q=0.8")
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")

	resp, err := client.Do(req)
	if err != nil {
		return fetchResult{status: "title_only"}
	}
	defer resp.Body.Close()

	body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxBodyBytes))
	if isDeadStatus(resp.StatusCode) {
		return fetchResult{status: "dead"}
	}
	if readErr != nil && len(body) == 0 {
		return fetchResult{status: "title_only"}
	}
	okStatus := resp.StatusCode >= 200 && resp.StatusCode < 300

	switch kind {
	case fetchKindGreenhouse:
		if okStatus {
			title, text, loc := extractGreenhouseJSON(body)
			if text != "" {
				if isDeadText(text) {
					return fetchResult{status: "dead"}
				}
				return fetchResult{status: "jd", text: text, title: title, location: loc}
			}
		}
		if isDeadText(stripHTML(string(body))) {
			return fetchResult{status: "dead"}
		}
		return fetchResult{status: "title_only"}
	case fetchKindLever:
		if okStatus {
			title, text, loc := extractLeverJSON(body)
			if text != "" {
				if isDeadText(text) {
					return fetchResult{status: "dead"}
				}
				return fetchResult{status: "jd", text: text, title: title, location: loc}
			}
		}
		if isDeadText(stripHTML(string(body))) {
			return fetchResult{status: "dead"}
		}
		return fetchResult{status: "title_only"}
	default:
		text := extractJobText(string(body))
		if isDeadText(text) {
			return fetchResult{status: "dead"}
		}
		if okStatus && looksBlockedOrLogin(string(body), text) {
			return fetchResult{status: "title_only"}
		}
		if okStatus && len([]rune(strings.TrimSpace(text))) >= 40 {
			return fetchResult{status: "jd", text: text}
		}
		return fetchResult{status: "title_only"}
	}
}

// ---------- Stage 2 concurrent pool ----------

func scoreCandidate(ctx context.Context, client *http.Client, limiters *hostLimiterRegistry, cand Candidate, skillTokens []string, preferIndia, isEarlyCareer bool, yearsOfExperience float64) (Candidate, bool, bool, bool) {
	res := fetchJobDescription(ctx, client, limiters, cand.URL)
	out := cand
	switch res.status {
	case "dead":
		return out, true, false, false
	case "jd":
		delta, _, minYears, hasMinYears, exclude := scoreJDWithExperience(res.text, skillTokens, preferIndia, isEarlyCareer, yearsOfExperience)
		if exclude {
			return out, false, true, true
		}
		out.Score = out.PreScore + delta
		if hasMinYears {
			out.MinYearsRequired = minYears
		}
		out.FetchStatus = "jd"
		out.JDExcerpt = buildExcerpt(res.text)
		return out, false, true, false
	default:
		out.Score = out.PreScore
		out.FetchStatus = "title_only"
		return out, false, false, false
	}
}

type progressFn func(done, total, live, dead int)

func fetchScoreCandidates(ctx context.Context, candidates []Candidate, concurrency int, skillTokens []string, preferIndia, isEarlyCareer bool, yearsOfExperience float64, onProgress progressFn) (alive []Candidate, fetched int, dead int, excludedByYears int) {
	if len(candidates) == 0 {
		return []Candidate{}, 0, 0, 0
	}
	if concurrency <= 0 {
		concurrency = defaultConcurrency
	}
	if concurrency > maxConcurrency {
		concurrency = maxConcurrency
	}
	if concurrency > len(candidates) {
		concurrency = len(candidates)
	}
	client := newHTTPClient()
	limiters := newHostLimiterRegistry()

	idxCh := make(chan int)
	type outcome struct {
		cand     Candidate
		dead     bool
		fetched  bool
		excluded bool
	}
	resCh := make(chan outcome)

	var wg sync.WaitGroup
	for w := 0; w < concurrency; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for idx := range idxCh {
				c, isDead, isFetched, isExcluded := scoreCandidate(ctx, client, limiters, candidates[idx], skillTokens, preferIndia, isEarlyCareer, yearsOfExperience)
				select {
				case resCh <- outcome{cand: c, dead: isDead, fetched: isFetched, excluded: isExcluded}:
				case <-ctx.Done():
					return
				}
			}
		}()
	}
	go func() {
		defer close(idxCh)
		for i := range candidates {
			select {
			case idxCh <- i:
			case <-ctx.Done():
				return
			}
		}
	}()
	go func() {
		wg.Wait()
		close(resCh)
	}()

	alive = make([]Candidate, 0, len(candidates))
	done := 0
	for out := range resCh {
		done++
		if out.dead {
			dead++
		} else if out.excluded {
			excludedByYears++
			if out.fetched {
				fetched++
			}
		} else {
			alive = append(alive, out.cand)
			if out.fetched {
				fetched++
			}
		}
		if onProgress != nil && (done%15 == 0 || done == len(candidates)) {
			onProgress(done, len(candidates), done-dead, dead)
		}
	}
	return alive, fetched, dead, excludedByYears
}

func sortCandidates(cands []Candidate) {
	sort.SliceStable(cands, func(i, j int) bool {
		if cands[i].Score != cands[j].Score {
			return cands[i].Score > cands[j].Score
		}
		if cands[i].PreScore != cands[j].PreScore {
			return cands[i].PreScore > cands[j].PreScore
		}
		return cands[i].Posted > cands[j].Posted
	})
}

// ---------- Output ----------

func writeJSONLine(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

func main() {
	start := time.Now()
	data, err := io.ReadAll(io.LimitReader(os.Stdin, 64*1024*1024))
	if err != nil {
		writeJSONLine(ErrorEvent{Type: "error", Error: "read stdin: " + err.Error()})
		os.Exit(1)
	}
	var in Input
	if err := json.Unmarshal(data, &in); err != nil {
		writeJSONLine(ErrorEvent{Type: "error", Error: "invalid input json: " + err.Error()})
		os.Exit(1)
	}
	if in.CandidateLimit <= 0 {
		in.CandidateLimit = defaultCandidateLimit
	}
	if in.FinalLimit <= 0 {
		in.FinalLimit = defaultFinalLimit
	}
	if in.Concurrency <= 0 {
		in.Concurrency = defaultConcurrency
	}
	if in.Concurrency > maxConcurrency {
		in.Concurrency = maxConcurrency
	}

	sieved, excluded := sieveItems(in.Items, in.PreferIndia, in.IsEarlyCareer, in.SkillTokens, in.CandidateLimit)
	alive := []Candidate{}
	fetched := 0
	dead := 0
	if len(sieved) > 0 {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		var excludedByYears int
		alive, fetched, dead, excludedByYears = fetchScoreCandidates(ctx, sieved, in.Concurrency, in.SkillTokens, in.PreferIndia, in.IsEarlyCareer, in.YearsOfExperience,
			func(done, total, live, dead int) {
				writeJSONLine(ProgressEvent{Type: "progress", Done: done, Total: total, Live: live, Dead: dead})
			})
		excluded += excludedByYears
	}
	sortCandidates(alive)
	if len(alive) > in.FinalLimit {
		alive = alive[:in.FinalLimit]
	}
	if alive == nil {
		alive = []Candidate{}
	}
	writeJSONLine(Result{
		Type:       "result",
		Total:      len(in.Items),
		Excluded:   excluded,
		Sieved:     len(sieved),
		Fetched:    fetched,
		Dead:       dead,
		DurationMs: time.Since(start).Milliseconds(),
		Candidates: alive,
	})
}
