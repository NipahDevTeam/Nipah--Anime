package animepahe

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"miruro/backend/extensions"
)

func TestBlockedAPIRequestDoesNotStartBrowserFallback(t *testing.T) {
	requests := make(chan struct{}, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case requests <- struct{}{}:
		default:
		}
		w.WriteHeader(http.StatusForbidden)
		fmt.Fprint(w, `<title>Attention Required! | Cloudflare</title><h1>Sorry, you have been blocked</h1>`)
	}))
	defer server.Close()

	originalCookies := getAnimePaheValidCookies
	t.Cleanup(func() { getAnimePaheValidCookies = originalCookies })
	getAnimePaheValidCookies = func(string) ([]*http.Cookie, error) {
		t.Error("a hard access block must not launch a cookie refresh")
		return nil, errors.New("unexpected cookie refresh")
	}

	_, err := fetchAPIWithBrowserFallback(server.URL + "/api?m=release")
	if !errors.Is(err, ErrAccessBlocked) {
		t.Fatalf("expected the provider access error, got %v", err)
	}
	if got := len(requests); got != 1 {
		t.Fatalf("expected a single HTTP request, got %d", got)
	}
}

func TestExtractKwikURLsDetectsExplicitAudioLabels(t *testing.T) {
	body := `
	<div class="dropdown-menu">
		<a class="dropdown-item" data-src="https://kwik.cx/e/sub720">JPN &middot; 720p</a>
		<a class="dropdown-item" data-src="https://kwik.cx/e/dub1080">ENG &middot; 1080p</a>
	</div>
	`

	entries := extractAnimePaheKwikEntries(body)
	if len(entries) != 2 {
		t.Fatalf("expected 2 entries, got %d", len(entries))
	}

	byURL := map[string]kwikEntry{}
	for _, entry := range entries {
		byURL[entry.url] = entry
	}

	if got := byURL["https://kwik.cx/e/sub720"].audio; got != "sub" {
		t.Fatalf("expected sub audio label, got %q", got)
	}
	if got := byURL["https://kwik.cx/e/sub720"].quality; got != "720p" {
		t.Fatalf("expected 720p quality, got %q", got)
	}
	if got := byURL["https://kwik.cx/e/dub1080"].audio; got != "dub" {
		t.Fatalf("expected dub audio label, got %q", got)
	}
	if got := byURL["https://kwik.cx/e/dub1080"].quality; got != "1080p" {
		t.Fatalf("expected 1080p quality, got %q", got)
	}
}

func TestExtractKwikURLsDetectsNestedAudioLabels(t *testing.T) {
	body := `
	<ul class="quality-list">
		<li>
			<button type="button" data-src="https://kwik.cx/e/sub480">
				<span class="audio-pill">Japanese</span>
				<span class="quality-pill">480p</span>
			</button>
		</li>
		<li>
			<button type="button" data-src="https://kwik.cx/e/dub720">
				<span class="audio-pill">ENG</span>
				<span class="quality-pill">720p</span>
			</button>
		</li>
	</ul>
	`

	entries := extractAnimePaheKwikEntries(body)
	if len(entries) != 2 {
		t.Fatalf("expected 2 entries, got %d", len(entries))
	}

	byURL := map[string]kwikEntry{}
	for _, entry := range entries {
		byURL[entry.url] = entry
	}

	if got := byURL["https://kwik.cx/e/sub480"].audio; got != "sub" {
		t.Fatalf("expected nested sub audio label, got %q", got)
	}
	if got := byURL["https://kwik.cx/e/sub480"].quality; got != "480p" {
		t.Fatalf("expected nested 480p quality, got %q", got)
	}
	if got := byURL["https://kwik.cx/e/dub720"].audio; got != "dub" {
		t.Fatalf("expected nested dub audio label, got %q", got)
	}
	if got := byURL["https://kwik.cx/e/dub720"].quality; got != "720p" {
		t.Fatalf("expected nested 720p quality, got %q", got)
	}
}

func TestNormalizeAnimePaheKwikEntriesTreatsUnknownEntriesAsSubWhenDubExists(t *testing.T) {
	entries := normalizeAnimePaheKwikEntries([]kwikEntry{
		{url: "https://kwik.cx/e/sub360", quality: "360p"},
		{url: "https://kwik.cx/e/sub720", quality: "720p"},
		{url: "https://kwik.cx/e/dub1080", quality: "1080p", audio: "dub"},
	})

	if len(entries) != 3 {
		t.Fatalf("expected 3 entries, got %d", len(entries))
	}
	if entries[0].audio != "sub" {
		t.Fatalf("expected first unlabeled entry to normalize as sub, got %q", entries[0].audio)
	}
	if entries[1].audio != "sub" {
		t.Fatalf("expected second unlabeled entry to normalize as sub, got %q", entries[1].audio)
	}
	if entries[2].audio != "dub" {
		t.Fatalf("expected explicit dub label to remain dub, got %q", entries[2].audio)
	}

	variants := animePaheAudioVariants(entries)
	if !variants["sub"] || !variants["dub"] {
		t.Fatalf("expected both sub and dub variants, got %#v", variants)
	}
}

func TestGetEpisodesFetchesRemainingPagesConcurrentlyAfterFirstPage(t *testing.T) {
	originalFetchAPIWithBrowserFallback := fetchAnimePaheAPIWithBrowserFallback
	defer func() {
		fetchAnimePaheAPIWithBrowserFallback = originalFetchAPIWithBrowserFallback
	}()

	pageTwoRequested := make(chan struct{}, 1)
	pageThreeRequested := make(chan struct{}, 1)
	releaseBlockedPages := make(chan struct{})

	fetchAnimePaheAPIWithBrowserFallback = func(rawURL string) (string, error) {
		switch {
		case strings.Contains(rawURL, "page=1"):
			return `{"current_page":1,"last_page":3,"data":[{"episode":1,"session":"ep1"},{"episode":2,"session":"ep2"}]}`, nil
		case strings.Contains(rawURL, "page=2"):
			pageTwoRequested <- struct{}{}
			<-releaseBlockedPages
			return `{"current_page":2,"last_page":3,"data":[{"episode":3,"session":"ep3"},{"episode":4,"session":"ep4"}]}`, nil
		case strings.Contains(rawURL, "page=3"):
			pageThreeRequested <- struct{}{}
			<-releaseBlockedPages
			return `{"current_page":3,"last_page":3,"data":[{"episode":5,"session":"ep5"}]}`, nil
		default:
			return "", fmt.Errorf("unexpected url %s", rawURL)
		}
	}

	done := make(chan []extensions.Episode, 1)
	errCh := make(chan error, 1)
	go func() {
		episodes, err := New().GetEpisodes("anime-session")
		if err != nil {
			errCh <- err
			return
		}
		done <- episodes
	}()

	select {
	case <-pageTwoRequested:
	case err := <-errCh:
		t.Fatalf("get episodes failed before second page request: %v", err)
	case <-time.After(500 * time.Millisecond):
		t.Fatalf("timed out waiting for second page request")
	}

	select {
	case <-pageThreeRequested:
	case err := <-errCh:
		t.Fatalf("get episodes failed before third page request: %v", err)
	case <-time.After(500 * time.Millisecond):
		t.Fatalf("expected third page request to be issued without waiting for page two to finish")
	}

	close(releaseBlockedPages)

	select {
	case episodes := <-done:
		if len(episodes) != 5 {
			t.Fatalf("expected 5 episodes after concurrent fetch, got %d", len(episodes))
		}
		if episodes[0].Number != 1 || episodes[len(episodes)-1].Number != 5 {
			t.Fatalf("expected ascending episode list, got %#v", episodes)
		}
	case err := <-errCh:
		t.Fatalf("get episodes returned error: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for episodes result")
	}
}

func TestResolveAnimePaheSourcesConcurrentlyPreservesOrder(t *testing.T) {
	entries := []kwikEntry{
		{url: "https://kwik.cx/e/360", quality: "360p", audio: "sub"},
		{url: "https://kwik.cx/e/720", quality: "720p", audio: "sub"},
		{url: "https://kwik.cx/e/1080", quality: "1080p", audio: "sub"},
	}

	started := make(chan string, len(entries))
	release := make(chan struct{})
	var (
		mu         sync.Mutex
		active     int
		maxActive  int
		startCount int
		resolveLog []string
	)

	sources := resolveAnimePaheStreamSources(entries, "https://animepahe.pw/play/example", func(kwikURL, referer string) (string, string) {
		mu.Lock()
		active++
		if active > maxActive {
			maxActive = active
		}
		startCount++
		if startCount == len(entries) {
			close(release)
		}
		resolveLog = append(resolveLog, kwikURL+"|"+referer)
		mu.Unlock()

		started <- kwikURL
		<-release

		mu.Lock()
		active--
		mu.Unlock()
		return "https://cdn.example/" + strings.TrimPrefix(kwikURL, "https://kwik.cx/e/") + "/uwu.m3u8", ""
	})

	if maxActive < 2 {
		t.Fatalf("expected concurrent kwik resolution, max active=%d", maxActive)
	}
	if len(started) != len(entries) {
		t.Fatalf("expected all resolvers to start before completion, got %d starts", len(started))
	}
	if len(resolveLog) != len(entries) {
		t.Fatalf("expected resolver to be invoked for every kwik entry, got %d calls", len(resolveLog))
	}

	if len(sources) != len(entries) {
		t.Fatalf("expected %d sources, got %d", len(entries), len(sources))
	}
	for i, source := range sources {
		if source.Quality != entries[i].quality {
			t.Fatalf("expected source %d quality %q, got %q", i, entries[i].quality, source.Quality)
		}
		if source.Referer != entries[i].url {
			t.Fatalf("expected source %d referer %q, got %q", i, entries[i].url, source.Referer)
		}
	}
}
