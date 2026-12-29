//! Selectable search methods (`exact`, `bm25`, `fuzzy`, `phonetic`, `vector`, `hybrid`) and
//! metadata filters (`types`, `folders`, `dateFrom`, `dateTo`) for the platform search service.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use crate::commands::search::{ProjectSearchResponse, ProjectSearchResult, SearchImageRef};
use crate::commands::vectorstore;

const MAX_SCAN_FILES: usize = 10_000;
const SNIPPET_WINDOW: usize = 90;
const BM25_K1: f64 = 1.2;
const BM25_B: f64 = 0.75;
const TITLE_TERM_BOOST: f64 = 3.0;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchOptions {
    /// `"hybrid"` (default), `"exact"`, `"bm25"` (or `"keyword"`), `"fuzzy"`, `"phonetic"`, `"vector"`.
    pub method: Option<String>,
    /// Optional frontmatter `type` filter, e.g. `["person", "concept"]`.
    pub types: Vec<String>,
    /// Optional wiki folder prefixes, e.g. `["people", "wiki/concepts"]`.
    pub folders: Vec<String>,
    /// Inclusive lower bound (`YYYY-MM-DD`).
    pub date_from: Option<String>,
    /// Inclusive upper bound (`YYYY-MM-DD`).
    pub date_to: Option<String>,
}

impl SearchOptions {
    /// Returns the chosen search method in its standard spelling. Missing or
    /// unknown methods become "hybrid", and "keyword" becomes "bm25".
    pub fn normalized_method(&self) -> &str {
        match self
            .method
            .as_deref()
            .map(str::trim)
            .unwrap_or("hybrid")
            .to_ascii_lowercase()
            .as_str()
        {
            "exact" => "exact",
            "bm25" | "keyword" => "bm25",
            "fuzzy" => "fuzzy",
            "phonetic" => "phonetic",
            "vector" => "vector",
            _ => "hybrid",
        }
    }

    /// Whether this method uses a query embedding.
    pub fn needs_vector(&self) -> bool {
        matches!(self.normalized_method(), "vector" | "hybrid")
    }
}

struct ScannedDoc {
    rel_path: String,
    stem: String,
    title: String,
    aliases: Vec<String>,
    content: String,
}

fn frontmatter_slice(content: &str) -> Option<&str> {
    let rest = content
        .strip_prefix("---\n")
        .or_else(|| content.strip_prefix("---\r\n"))?;
    let end = rest.find("\n---").or_else(|| rest.find("\r\n---"))?;
    Some(&rest[..end])
}

fn parse_scalar_field(fm: &str, key: &str) -> Option<String> {
    let prefix = format!("{key}:");
    for line in fm.lines() {
        let trimmed = line.trim();
        if let Some(after) = trimmed.strip_prefix(&prefix) {
            let cleaned = after.trim().trim_matches(|c| c == '"' || c == '\'');
            if !cleaned.is_empty() {
                return Some(cleaned.to_string());
            }
        }
    }
    None
}

fn extract_doc_title(content: &str, fallback_stem: &str) -> String {
    if let Some(fm) = frontmatter_slice(content) {
        if let Some(title) = parse_scalar_field(fm, "title") {
            return title;
        }
    }
    for line in content.lines() {
        if let Some(h1) = line.trim().strip_prefix("# ") {
            let t = h1.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    fallback_stem.to_string()
}

fn extract_doc_date(content: &str, stem: &str) -> Option<String> {
    if let Some(fm) = frontmatter_slice(content) {
        for key in ["date", "updated", "created", "clipped"] {
            if let Some(val) = parse_scalar_field(fm, key) {
                if val.len() >= 10 && val.as_bytes().get(4) == Some(&b'-') {
                    return Some(val[..10].to_string());
                }
            }
        }
    }
    let bytes = stem.as_bytes();
    if bytes.len() >= 10 {
        for i in 0..=(bytes.len() - 10) {
            let sub = &stem[i..i + 10];
            let b = sub.as_bytes();
            let looks_iso = b[0].is_ascii_digit()
                && b[1].is_ascii_digit()
                && b[2].is_ascii_digit()
                && b[3].is_ascii_digit()
                && b[4] == b'-'
                && b[5].is_ascii_digit()
                && b[6].is_ascii_digit()
                && b[7] == b'-'
                && b[8].is_ascii_digit()
                && b[9].is_ascii_digit();
            if looks_iso {
                return Some(sub.to_string());
            }
        }
    }
    None
}

/// Returns the other names of a page, from the front matter `aliases` field and
/// from "Also known as:" lines in the text.
pub fn extract_aliases(content: &str) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(fm) = frontmatter_slice(content) {
        for line in fm.lines() {
            let trimmed = line.trim();
            if let Some(after) = trimmed.strip_prefix("aliases:") {
                let v = after.trim();
                if let Some(inner) = v.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
                    for part in inner.split(',') {
                        let cleaned = part.trim().trim_matches(|c| c == '"' || c == '\'');
                        if !cleaned.is_empty() {
                            out.push(cleaned.to_string());
                        }
                    }
                } else if !v.is_empty() {
                    out.push(v.trim_matches(|c| c == '"' || c == '\'').to_string());
                }
            }
        }
    }
    for line in content.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Also known as:") {
            for part in rest.split(',') {
                let cleaned = part.trim();
                if !cleaned.is_empty() {
                    out.push(cleaned.to_string());
                }
            }
        }
    }
    out
}

/// Returns true when a page passes the folder, type and date filters of the
/// search options. Empty filters let every page pass.
pub fn page_matches_filters(
    rel_path: &str,
    content: &str,
    stem: &str,
    opts: &SearchOptions,
) -> bool {
    if !opts.folders.is_empty() {
        let norm_rel = rel_path.replace('\\', "/").to_ascii_lowercase();
        let without_wiki = norm_rel.strip_prefix("wiki/").unwrap_or(&norm_rel);
        let folder_ok = opts.folders.iter().any(|folder| {
            let f = folder
                .replace('\\', "/")
                .trim_matches('/')
                .to_ascii_lowercase();
            let f_short = f.strip_prefix("wiki/").unwrap_or(&f);
            norm_rel.starts_with(&format!("wiki/{f_short}/"))
                || without_wiki.starts_with(&format!("{f_short}/"))
        });
        if !folder_ok {
            return false;
        }
    }
    if !opts.types.is_empty() {
        let page_type = frontmatter_slice(content)
            .and_then(|fm| parse_scalar_field(fm, "type"))
            .unwrap_or_default()
            .to_ascii_lowercase();
        let type_ok = opts
            .types
            .iter()
            .any(|t| t.trim().eq_ignore_ascii_case(&page_type));
        if !type_ok {
            return false;
        }
    }
    let has_from = opts
        .date_from
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let has_to = opts
        .date_to
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    if has_from || has_to {
        let Some(doc_date) = extract_doc_date(content, stem) else {
            return false;
        };
        if let Some(from) = opts
            .date_from
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if doc_date.as_str() < from {
                return false;
            }
        }
        if let Some(to) = opts
            .date_to
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if doc_date.as_str() > to {
                return false;
            }
        }
    }
    true
}

fn is_cjk(c: char) -> bool {
    ('\u{3400}'..='\u{9fff}').contains(&c)
}

/// Split text into lower-case words. Chinese, Japanese and Korean text has no
/// spaces between words, so a run of those characters becomes overlapping
/// pairs of characters instead ("总资产" gives "总资" and "资产").
fn tokenize_words(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for word in text
        .split(|c: char| !c.is_alphanumeric() && c != '-' && c != '_')
        .map(|w| w.trim_matches(|c| c == '-' || c == '_').to_lowercase())
    {
        if !word.chars().any(is_cjk) {
            if word.chars().count() >= 2 {
                out.push(word);
            }
            continue;
        }
        // Mixed text such as "q3报告": keep the non-CJK parts as words and
        // turn each CJK run into character pairs.
        let mut run: Vec<char> = Vec::new();
        let mut rest = String::new();
        for c in word.chars().map(Some).chain(std::iter::once(None)) {
            let cjk = c.is_some_and(is_cjk);
            if cjk || c.is_none() {
                if rest.chars().count() >= 2 {
                    out.push(rest.clone());
                }
                rest.clear();
            }
            if !cjk {
                match run.len() {
                    0 => {}
                    1 => out.push(run[0].to_string()),
                    _ => out.extend(run.windows(2).map(|pair| pair.iter().collect::<String>())),
                }
                run.clear();
            }
            match c {
                Some(c) if cjk => run.push(c),
                Some(c) => rest.push(c),
                None => {}
            }
        }
    }
    out
}

/// Cross-language phonetic code for person names and terms (Double-Metaphone-style consonant skeleton).
pub fn phonetic_code(word: &str) -> String {
    let mut s = word
        .trim()
        .to_lowercase()
        .replace("ph", "f")
        .replace("sch", "sk")
        .replace("chr", "kr")
        .replace("ck", "k")
        .replace("gh", "g")
        .replace("kn", "n")
        .replace("wr", "r")
        .replace("dt", "t")
        .replace('z', "s")
        .replace('v', "f")
        .replace('w', "f")
        .replace('q', "k")
        .replace('x', "ks")
        .replace('y', "i");

    // Map common European accented letters to ASCII base letters.
    s = s
        .chars()
        .map(|c| match c {
            'á' | 'à' | 'â' | 'ä' | 'ã' | 'å' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' => 'i',
            'ó' | 'ò' | 'ô' | 'ö' | 'õ' | 'ø' => 'o',
            'ú' | 'ù' | 'û' | 'ü' => 'u',
            'ñ' => 'n',
            'ç' => 's',
            other => other,
        })
        .filter(|c| c.is_ascii_alphabetic())
        .collect();

    let mut out = String::new();
    let mut prev: Option<char> = None;
    for (idx, ch) in s.chars().enumerate() {
        let mapped = match ch {
            'c' => 'k',
            other => other,
        };
        let is_vowel = matches!(mapped, 'a' | 'e' | 'i' | 'o' | 'u');
        if is_vowel && idx > 0 {
            prev = Some(mapped);
            continue;
        }
        if mapped == 'h' && idx > 0 {
            continue;
        }
        if prev != Some(mapped) {
            out.push(mapped.to_ascii_uppercase());
        }
        prev = Some(mapped);
    }
    out
}

/// Counts the fewest single-character inserts, deletes or changes that turn one
/// text into the other (the Levenshtein distance), for fuzzy matching.
pub fn edit_distance(a: &str, b: &str) -> usize {
    let ac: Vec<char> = a.chars().collect();
    let bc: Vec<char> = b.chars().collect();
    if ac.is_empty() {
        return bc.len();
    }
    if bc.is_empty() {
        return ac.len();
    }
    let mut prev: Vec<usize> = (0..=bc.len()).collect();
    let mut curr = vec![0usize; bc.len() + 1];
    for (i, &ca) in ac.iter().enumerate() {
        curr[0] = i + 1;
        for (j, &cb) in bc.iter().enumerate() {
            let cost = usize::from(ca != cb);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[bc.len()]
}

fn snippet_around(content: &str, needle_lower: &str) -> String {
    let body = super::search::strip_yaml_frontmatter(content);
    let target = if body.trim().is_empty() {
        content
    } else {
        body
    };
    let lower = target.to_lowercase();
    if let Some(byte_pos) = lower.find(needle_lower) {
        let chars: Vec<char> = target.chars().collect();
        let char_pos = target[..byte_pos].chars().count();
        let start = char_pos.saturating_sub(SNIPPET_WINDOW / 2);
        let end = (char_pos + needle_lower.chars().count() + SNIPPET_WINDOW / 2).min(chars.len());
        let slice: String = chars[start..end].iter().collect();
        return slice.replace('\n', " ").trim().to_string();
    }
    target
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.trim().starts_with("---"))
        .take(2)
        .collect::<Vec<_>>()
        .join(" ")
}

fn scan_filtered_docs(project_path: &str, opts: &SearchOptions) -> Vec<ScannedDoc> {
    let wiki_root = Path::new(project_path).join("wiki");
    if !wiki_root.exists() {
        return Vec::new();
    }
    let mut docs = Vec::new();
    for entry in WalkDir::new(&wiki_root).into_iter().filter_map(Result::ok) {
        if docs.len() >= MAX_SCAN_FILES {
            break;
        }
        if !entry.file_type().is_file()
            || !entry
                .path()
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
        {
            continue;
        }
        let Ok(content) = fs::read_to_string(entry.path()) else {
            continue;
        };
        let rel_path = entry
            .path()
            .strip_prefix(project_path)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");
        let stem = entry
            .path()
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_string();
        if !page_matches_filters(&rel_path, &content, &stem, opts) {
            continue;
        }
        let title = extract_doc_title(&content, &stem);
        let aliases = extract_aliases(&content);
        docs.push(ScannedDoc {
            rel_path,
            stem,
            title,
            aliases,
            content,
        });
    }
    docs
}

fn make_result(
    doc: &ScannedDoc,
    score: f64,
    title_match: bool,
    needle: &str,
    include_content: bool,
    matched_by: &str,
    reasons: Vec<String>,
) -> ProjectSearchResult {
    ProjectSearchResult {
        path: doc.rel_path.clone(),
        title: doc.title.clone(),
        snippet: snippet_around(&doc.content, needle),
        title_match,
        score,
        vector_score: None,
        images: Vec::<SearchImageRef>::new(),
        content: include_content.then(|| doc.content.clone()),
        graph_related_to: Vec::new(),
        matched_by: Some(matched_by.to_string()),
        match_reasons: reasons,
    }
}

fn search_exact(
    docs: &[ScannedDoc],
    query: &str,
    include_content: bool,
) -> Vec<ProjectSearchResult> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Vec::new();
    }
    let mut hits = Vec::new();
    for doc in docs {
        let title_lower = doc.title.to_lowercase();
        let stem_lower = doc.stem.to_lowercase();
        let content_lower = doc.content.to_lowercase();
        let in_stem = stem_lower.contains(&q);
        let in_title = title_lower.contains(&q);
        let occ = content_lower.matches(&q).count();
        if !in_stem && !in_title && occ == 0 {
            continue;
        }
        let mut reasons = Vec::new();
        let mut score = 0.0;
        if stem_lower == q || title_lower == q {
            score += 200.0;
            reasons.push(format!("exact title/slug match \"{query}\""));
        } else if in_title || in_stem {
            score += 80.0;
            reasons.push(format!("exact substring in title \"{query}\""));
        }
        if occ > 0 {
            score += (occ.min(20) as f64) * 10.0;
            reasons.push(format!("{occ} exact occurrence(s) in page"));
        }
        hits.push(make_result(
            doc,
            score,
            in_title || in_stem,
            &q,
            include_content,
            "exact",
            reasons,
        ));
    }
    hits
}

fn search_bm25(
    docs: &[ScannedDoc],
    query: &str,
    include_content: bool,
) -> Vec<ProjectSearchResult> {
    let q_terms: Vec<String> = {
        let mut seen = BTreeSet::new();
        tokenize_words(query)
            .into_iter()
            .filter(|t| seen.insert(t.clone()))
            .collect()
    };
    if q_terms.is_empty() || docs.is_empty() {
        return Vec::new();
    }

    let doc_tokens: Vec<(BTreeMap<String, usize>, BTreeMap<String, usize>, usize)> = docs
        .iter()
        .map(|doc| {
            let mut body_tf = BTreeMap::new();
            let words = tokenize_words(&doc.content);
            let len = words.len().max(1);
            for w in words {
                *body_tf.entry(w).or_insert(0) += 1;
            }
            let mut title_tf = BTreeMap::new();
            for w in tokenize_words(&doc.title) {
                *title_tf.entry(w).or_insert(0) += 1;
            }
            (title_tf, body_tf, len)
        })
        .collect();

    let total_docs = docs.len() as f64;
    let avg_dl = doc_tokens.iter().map(|(_, _, l)| *l).sum::<usize>() as f64 / total_docs;

    let mut idf = BTreeMap::new();
    for term in &q_terms {
        let df = doc_tokens
            .iter()
            .filter(|(t_tf, b_tf, _)| t_tf.contains_key(term) || b_tf.contains_key(term))
            .count() as f64;
        let val = (1.0 + (total_docs - df + 0.5) / (df + 0.5)).ln();
        idf.insert(term.clone(), val);
    }

    let mut hits = Vec::new();
    for (idx, doc) in docs.iter().enumerate() {
        let (title_tf, body_tf, dl) = &doc_tokens[idx];
        let mut score = 0.0;
        let mut matched_terms = Vec::new();
        let mut title_hit = false;

        for term in &q_terms {
            let t_count = *title_tf.get(term).unwrap_or(&0);
            let b_count = *body_tf.get(term).unwrap_or(&0);
            if t_count == 0 && b_count == 0 {
                continue;
            }
            if t_count > 0 {
                title_hit = true;
            }
            let tf = (t_count as f64) * TITLE_TERM_BOOST + (b_count as f64);
            let term_idf = *idf.get(term).unwrap_or(&0.0);
            let denom = tf + BM25_K1 * (1.0 - BM25_B + BM25_B * (*dl as f64 / avg_dl.max(1.0)));
            score += term_idf * (tf * (BM25_K1 + 1.0)) / denom;
            matched_terms.push(term.clone());
        }

        if !matched_terms.is_empty() {
            let first = matched_terms[0].clone();
            hits.push(make_result(
                doc,
                score,
                title_hit,
                &first,
                include_content,
                "bm25",
                vec![format!("BM25 matched terms: {}", matched_terms.join(", "))],
            ));
        }
    }
    hits
}

fn candidate_name_tokens(doc: &ScannedDoc) -> Vec<(String, bool)> {
    let mut tokens = Vec::new();
    for w in tokenize_words(&doc.title) {
        tokens.push((w, true));
    }
    for alias in &doc.aliases {
        for w in tokenize_words(alias) {
            tokens.push((w, true));
        }
    }
    let mut body_seen = BTreeSet::new();
    for w in tokenize_words(&doc.content).into_iter().take(400) {
        if body_seen.insert(w.clone()) {
            tokens.push((w, false));
        }
    }
    tokens
}

fn search_fuzzy(
    docs: &[ScannedDoc],
    query: &str,
    include_content: bool,
) -> Vec<ProjectSearchResult> {
    let q_terms = tokenize_words(query);
    if q_terms.is_empty() {
        return Vec::new();
    }
    let mut hits = Vec::new();
    for doc in docs {
        let candidates = candidate_name_tokens(doc);
        let mut score = 0.0;
        let mut title_hit = false;
        let mut reasons = Vec::new();
        let mut best_needle = String::new();

        for q in &q_terms {
            let q_len = q.chars().count();
            let max_dist = if q_len >= 7 {
                2
            } else if q_len >= 4 {
                1
            } else {
                0
            };
            let mut best: Option<(usize, String, bool)> = None;
            for (cand, in_title) in &candidates {
                let len_diff = cand.chars().count().abs_diff(q_len);
                if len_diff > max_dist {
                    continue;
                }
                let d = edit_distance(q, cand);
                if d <= max_dist
                    && best
                        .as_ref()
                        .is_none_or(|(bd, _, bt)| d < *bd || (d == *bd && *in_title && !*bt))
                {
                    best = Some((d, cand.clone(), *in_title));
                }
            }
            if let Some((dist, word, in_title)) = best {
                if in_title {
                    title_hit = true;
                }
                if best_needle.is_empty() {
                    best_needle = word.clone();
                }
                let base = if dist == 0 {
                    30.0
                } else if dist == 1 {
                    20.0
                } else {
                    10.0
                };
                score += if in_title { base * 2.5 } else { base };
                reasons.push(format!("fuzzy \"{q}\" ~ \"{word}\" (distance {dist})"));
            }
        }

        if !reasons.is_empty() {
            hits.push(make_result(
                doc,
                score,
                title_hit,
                &best_needle,
                include_content,
                "fuzzy",
                reasons,
            ));
        }
    }
    hits
}

fn search_phonetic(
    docs: &[ScannedDoc],
    query: &str,
    include_content: bool,
) -> Vec<ProjectSearchResult> {
    let q_codes: Vec<(String, String)> = tokenize_words(query)
        .into_iter()
        .filter_map(|w| {
            let code = phonetic_code(&w);
            (code.len() >= 2).then_some((w, code))
        })
        .collect();
    if q_codes.is_empty() {
        return Vec::new();
    }

    let mut hits = Vec::new();
    for doc in docs {
        let candidates = candidate_name_tokens(doc);
        let mut score = 0.0;
        let mut title_hit = false;
        let mut reasons = Vec::new();
        let mut first_word = String::new();

        for (q_word, q_code) in &q_codes {
            let matched = candidates
                .iter()
                .find(|(cand, _)| phonetic_code(cand) == *q_code);
            if let Some((cand, in_title)) = matched {
                if *in_title {
                    title_hit = true;
                }
                if first_word.is_empty() {
                    first_word = cand.clone();
                }
                score += if *in_title { 50.0 } else { 18.0 };
                reasons.push(format!(
                    "phonetic \"{q_word}\" ~ \"{cand}\" (code {q_code})"
                ));
            }
        }

        if !reasons.is_empty() {
            hits.push(make_result(
                doc,
                score,
                title_hit,
                &first_word,
                include_content,
                "phonetic",
                reasons,
            ));
        }
    }
    hits
}

/// Runs a search with the method chosen in the options. Hybrid search goes to the
/// main search; the other methods scan the filtered pages here. Returns at most 50 hits.
pub async fn run_selectable_search(
    project_path: String,
    query: String,
    top_k: usize,
    include_content: bool,
    query_embedding: Option<Vec<f32>>,
    options: SearchOptions,
) -> Result<ProjectSearchResponse, String> {
    if query.trim().is_empty() {
        return Err("query is required".to_string());
    }
    let limit = top_k.clamp(1, 50);
    let method = options.normalized_method().to_string();
    if method == "hybrid" {
        return crate::commands::search::search_project_filtered(
            project_path,
            query,
            limit,
            include_content,
            query_embedding,
            options,
        )
        .await;
    }

    let docs = {
        let pp = project_path.clone();
        let opts = options.clone();
        tauri::async_runtime::spawn_blocking(move || scan_filtered_docs(&pp, &opts))
            .await
            .map_err(|e| format!("search scan failed: {e}"))?
    };

    let by_vector_id: BTreeMap<String, usize> = docs
        .iter()
        .enumerate()
        .map(|(i, doc)| {
            let vid = doc
                .rel_path
                .strip_prefix("wiki/")
                .unwrap_or(&doc.rel_path)
                .trim_end_matches(".md")
                .to_string();
            (vid, i)
        })
        .collect();

    if method == "vector" {
        let mut results = Vec::new();
        let mut vector_hits = 0usize;
        if let Some(emb) = query_embedding.filter(|v| !v.is_empty()) {
            if let Ok(chunks) =
                vectorstore::vector_search_chunks(project_path, emb, limit * 3).await
            {
                let mut best_per_doc: BTreeMap<usize, f32> = BTreeMap::new();
                for hit in chunks {
                    if let Some(&doc_idx) = by_vector_id.get(&hit.page_id) {
                        let entry = best_per_doc.entry(doc_idx).or_insert(hit.score);
                        if hit.score > *entry {
                            *entry = hit.score;
                        }
                    }
                }
                vector_hits = best_per_doc.len();
                for (doc_idx, vscore) in best_per_doc {
                    let doc = &docs[doc_idx];
                    let mut r = make_result(
                        doc,
                        f64::from(vscore),
                        false,
                        &query.to_lowercase(),
                        include_content,
                        "vector",
                        vec![format!("vector similarity {vscore:.3}")],
                    );
                    r.vector_score = Some(vscore);
                    results.push(r);
                }
            }
        }
        results.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.path.cmp(&b.path))
        });
        results.truncate(limit);
        return Ok(ProjectSearchResponse {
            mode: "vector".to_string(),
            token_hits: 0,
            vector_hits,
            graph_hits: 0,
            results,
        });
    }

    let mut results = match method.as_str() {
        "exact" => search_exact(&docs, &query, include_content),
        "fuzzy" => search_fuzzy(&docs, &query, include_content),
        "phonetic" => search_phonetic(&docs, &query, include_content),
        _ => search_bm25(&docs, &query, include_content),
    };
    let token_hits = results.len();

    results.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.path.cmp(&b.path))
    });
    results.truncate(limit);

    Ok(ProjectSearchResponse {
        mode: method,
        token_hits,
        vector_hits: 0,
        graph_hits: 0,
        results,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phonetic_and_edit_distance_match_name_variants() {
        assert_eq!(phonetic_code("Jansen"), phonetic_code("Janssen"));
        assert_eq!(phonetic_code("Filip"), phonetic_code("Philip"));
        assert_eq!(phonetic_code("Steven"), phonetic_code("Stephen"));
        assert_eq!(edit_distance("Jansen", "Janssen"), 1);
    }

    #[test]
    fn tokenize_words_splits_cjk_runs_into_pairs() {
        assert_eq!(tokenize_words("总资产"), vec!["总资", "资产"]);
        assert_eq!(tokenize_words("q3报告 plan"), vec!["q3", "报告", "plan"]);
        assert_eq!(tokenize_words("报"), vec!["报"]);
        assert_eq!(tokenize_words("a Jan-Jansen"), vec!["jan-jansen"]);
    }

    #[tokio::test]
    async fn hybrid_with_filters_keeps_keyword_and_link_results_inside_the_filter() {
        let root =
            std::env::temp_dir().join(format!("llmwiki-search-hybrid-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("wiki/people")).unwrap();
        fs::create_dir_all(root.join("wiki/projects")).unwrap();
        fs::write(
            root.join("wiki/people/ada.md"),
            "---\ntype: person\ntitle: \"Ada\"\n---\n\nAda works on orbitcalc. See [[bob]].\n",
        )
        .unwrap();
        fs::write(
            root.join("wiki/people/bob.md"),
            "---\ntype: person\ntitle: \"Bob\"\n---\n\nBob reviews code.\n",
        )
        .unwrap();
        fs::write(
            root.join("wiki/projects/orbit.md"),
            "---\ntype: project\ntitle: \"Orbit\"\n---\n\nThe orbitcalc project. See [[ada]].\n",
        )
        .unwrap();
        let project = root.to_string_lossy().to_string();

        let all = run_selectable_search(
            project.clone(),
            "orbitcalc".to_string(),
            10,
            false,
            None,
            SearchOptions::default(),
        )
        .await
        .unwrap();
        let all_paths: Vec<&str> = all.results.iter().map(|r| r.path.as_str()).collect();
        assert!(all_paths.contains(&"wiki/projects/orbit.md"));
        assert!(all_paths.contains(&"wiki/people/ada.md"));
        let ada = all
            .results
            .iter()
            .find(|r| r.path == "wiki/people/ada.md")
            .unwrap();
        assert_eq!(ada.matched_by.as_deref(), Some("keyword"));
        assert!(ada
            .match_reasons
            .iter()
            .any(|reason| reason.contains("orbitcalc")));

        let people = run_selectable_search(
            project,
            "orbitcalc".to_string(),
            10,
            false,
            None,
            SearchOptions {
                folders: vec!["people".to_string()],
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let paths: Vec<&str> = people.results.iter().map(|r| r.path.as_str()).collect();
        assert!(!paths.contains(&"wiki/projects/orbit.md"));
        assert_eq!(paths.first().copied(), Some("wiki/people/ada.md"));
        let bob = people
            .results
            .iter()
            .find(|r| r.path == "wiki/people/bob.md")
            .expect("the linked page inside the filter is still added");
        assert_eq!(bob.matched_by.as_deref(), Some("graph"));
        assert_eq!(people.graph_hits, 1);

        let _removed = fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn supports_exact_bm25_fuzzy_phonetic_and_metadata_filters() {
        let root =
            std::env::temp_dir().join(format!("llmwiki-search-methods-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("wiki/people")).unwrap();
        fs::create_dir_all(root.join("wiki/projects")).unwrap();

        fs::write(
            root.join("wiki/people/jan-jansen.md"),
            "---\ntype: person\ntitle: \"Jan Jansen\"\ndate: 2026-11-10\naliases: [J. Jansen]\n---\n\nWorks on ticket PROJ-4021 with rarequantumtoken.\n",
        )
        .unwrap();
        fs::write(
            root.join("wiki/people/filip-berg.md"),
            "---\ntype: person\ntitle: \"Filip Berg\"\ndate: 2026-09-01\n---\n\nCommon words repeated.\n",
        )
        .unwrap();
        fs::write(
            root.join("wiki/projects/alpha.md"),
            "---\ntype: project\ntitle: \"Alpha\"\ndate: 2026-11-15\n---\n\nTicket PROJ-4021 milestone.\n",
        )
        .unwrap();

        let project = root.to_string_lossy().to_string();

        // Exact identifier lookup filtered to type=person.
        let exact = run_selectable_search(
            project.clone(),
            "PROJ-4021".to_string(),
            10,
            false,
            None,
            SearchOptions {
                method: Some("exact".to_string()),
                types: vec!["person".to_string()],
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(exact.results.len(), 1);
        assert_eq!(exact.results[0].path, "wiki/people/jan-jansen.md");
        assert_eq!(exact.results[0].matched_by.as_deref(), Some("exact"));
        assert!(!exact.results[0].match_reasons.is_empty());

        // Fuzzy typo lookup ("Janssen" -> "Jan Jansen").
        let fuzzy = run_selectable_search(
            project.clone(),
            "Janssen".to_string(),
            10,
            false,
            None,
            SearchOptions {
                method: Some("fuzzy".to_string()),
                folders: vec!["people".to_string()],
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(fuzzy.results.len(), 1);
        assert_eq!(fuzzy.results[0].path, "wiki/people/jan-jansen.md");

        // Phonetic name lookup ("Philip" -> "Filip Berg").
        let phonetic = run_selectable_search(
            project.clone(),
            "Philip".to_string(),
            10,
            false,
            None,
            SearchOptions {
                method: Some("phonetic".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            phonetic.results.first().map(|r| r.path.as_str()),
            Some("wiki/people/filip-berg.md")
        );

        // BM25 with date range filter excludes 2026-09-01.
        let bm25 = run_selectable_search(
            project,
            "rarequantumtoken".to_string(),
            10,
            false,
            None,
            SearchOptions {
                method: Some("bm25".to_string()),
                date_from: Some("2026-10-01".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(bm25.results.len(), 1);
        assert_eq!(bm25.results[0].matched_by.as_deref(), Some("bm25"));

        let _removed = fs::remove_dir_all(root);
    }
}
