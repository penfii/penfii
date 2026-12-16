//! Korean words with particles (PR-27, L4).
//!
//! The `ko_text` analyzer (nori) does not split every noun the same way with and without a particle: "기획서" is
//! [기획], but "기획서를" is [기획, 서] and "기획서가" [기획, 서가]. A search word must match all its tokens, so a person
//! who types the noun with a particle, as Korean is written, missed the page. The 2-3-gram field misses too ("서를" is
//! not in the title). So a word that ends in a common particle is also searched without it; the word as typed stays an
//! alternative, so nothing that matched before stops matching. This is a query-side rule: the index is unchanged.
//!
//! The same analyzer drops a leading syllable it reads as a prefix ("온보딩" is [보딩]), so its highlight covered part
//! of a word. A highlight in Hangul is widened to the whole word, without a trailing particle.

/// Common particles, longest first so "에서" is taken before "서" would be (it is not a particle alone here).
const PARTICLES: &[&str] = &[
    "에게서",
    "으로서",
    "으로써",
    "에서",
    "에게",
    "한테",
    "께서",
    "부터",
    "까지",
    "처럼",
    "보다",
    "으로",
    "을",
    "를",
    "이",
    "가",
    "은",
    "는",
    "의",
    "에",
    "로",
    "와",
    "과",
    "도",
    "만",
];

/// A stem must keep at least this many characters: "회의" is not "회" + "의".
const MIN_STEM: usize = 2;

fn is_hangul(ch: char) -> bool {
    ('\u{AC00}'..='\u{D7A3}').contains(&ch)
}

fn particle_of(word: &str) -> Option<&'static str> {
    PARTICLES
        .iter()
        .copied()
        .find(|particle| word.ends_with(particle))
}

/// The word without its trailing particle, when it has one and enough is left; None otherwise.
pub fn particle_stem(word: &str) -> Option<&str> {
    let particle = particle_of(word)?;
    let stem = &word[..word.len() - particle.len()];
    let last = stem.chars().last()?;
    // A particle follows a whole word: Hangul, or Latin letters and digits ("API를").
    let attached = is_hangul(last) || last.is_ascii_alphanumeric();
    (attached && stem.chars().count() >= MIN_STEM).then_some(stem)
}

/// Widens highlight marks (`open` .. `close`) in Hangul to the whole word, leaving out a trailing particle that was not
/// marked. Marks in other scripts are left as they are.
pub fn widen_marks(fragment: &str, open: char, close: char) -> String {
    let mut plain: Vec<char> = Vec::new();
    let mut hits: Vec<(usize, usize)> = Vec::new();
    let mut start = None;
    for ch in fragment.chars() {
        if ch == open {
            start = Some(plain.len());
        } else if ch == close {
            if let Some(s) = start.take() {
                hits.push((s, plain.len()));
            }
        } else {
            plain.push(ch);
        }
    }
    let word = |ch: char| ch.is_alphanumeric();
    let mut widened: Vec<(usize, usize)> = Vec::new();
    for (s, e) in hits {
        let (mut s, mut e) = (s, e);
        if s < e && plain[s..e].iter().any(|&ch| is_hangul(ch)) {
            while s > 0 && word(plain[s - 1]) {
                s -= 1;
            }
            let mut end = e;
            while end < plain.len() && word(plain[end]) {
                end += 1;
            }
            let rest: String = plain[e..end].iter().collect();
            let keep = match particle_of(&rest) {
                Some(particle) => rest.chars().count() - particle.chars().count(),
                None => rest.chars().count(),
            };
            e += keep;
        }
        match widened.last_mut() {
            Some(last) if s <= last.1 => last.1 = last.1.max(e),
            _ => widened.push((s, e)),
        }
    }
    let mut out = String::with_capacity(fragment.len());
    let mut next = widened.iter().peekable();
    let mut inside: Option<usize> = None;
    for (index, ch) in plain.iter().enumerate() {
        if inside == Some(index) {
            out.push(close);
            inside = None;
        }
        if inside.is_none()
            && let Some(&&(s, e)) = next.peek()
            && s == index
        {
            out.push(open);
            inside = Some(e);
            next.next();
        }
        out.push(*ch);
    }
    if inside.is_some() {
        out.push(close);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_three_syllable_noun_with_each_particle_has_its_stem() {
        for particle in PARTICLES {
            let word = format!("기획서{particle}");
            assert_eq!(particle_stem(&word), Some("기획서"), "{word}");
        }
        assert_eq!(particle_stem("API를"), Some("API"));
    }

    #[test]
    fn a_word_that_only_looks_like_one_keeps_its_letters() {
        // Too little would be left.
        assert_eq!(particle_stem("회의"), None);
        assert_eq!(particle_stem("사과"), None);
        // No particle.
        assert_eq!(particle_stem("기획서"), None);
        assert_eq!(particle_stem("온보딩"), None);
        // A particle alone, or after a space or a sign, is not stripped.
        assert_eq!(particle_stem("를"), None);
        assert_eq!(particle_stem("…를"), None);
    }

    const O: char = '[';
    const C: char = ']';

    #[test]
    fn a_hangul_highlight_covers_the_whole_word_without_its_particle() {
        assert_eq!(widen_marks("새 온[보딩] 안내", O, C), "새 [온보딩] 안내");
        assert_eq!(widen_marks("온[보딩]을 시작", O, C), "[온보딩]을 시작");
        assert_eq!(
            widen_marks("리뉴얼 [기획]서를 읽고", O, C),
            "리뉴얼 [기획서]를 읽고"
        );
        assert_eq!(widen_marks("[기획]서에서", O, C), "[기획서]에서");
    }

    #[test]
    fn other_marks_stay_and_neighbours_merge() {
        assert_eq!(widen_marks("[run] running", O, C), "[run] running");
        assert_eq!(widen_marks("no marks", O, C), "no marks");
        assert_eq!(widen_marks("[리뉴]얼 [기획]서", O, C), "[리뉴얼] [기획서]");
        assert_eq!(widen_marks("[리뉴][얼]", O, C), "[리뉴얼]");
    }
}
