//! Frame checkpoints are local to one instruction and one desktop surface.
//! Compare coherent RGB changes in the affected area, ignoring JPEG noise.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::sync::Arc;
use zune_jpeg::{JpegDecoder, zune_core::bytestream::ZCursor};

#[derive(Debug, Clone, Copy, serde::Serialize)]
struct Rect {
    x: usize,
    y: usize,
    width: usize,
    height: usize,
}
impl Rect {
    fn area(self) -> usize {
        self.width * self.height
    }
    fn right(self) -> usize {
        self.x + self.width
    }
    fn bottom(self) -> usize {
        self.y + self.height
    }
    fn include(&mut self, x: usize, y: usize) {
        let (r, b) = (self.right().max(x + 1), self.bottom().max(y + 1));
        self.x = self.x.min(x);
        self.y = self.y.min(y);
        self.width = r - self.x;
        self.height = b - self.y;
    }
    fn padded(self, full: Self) -> Self {
        let pad = 24.max((self.width.max(self.height) * 18).div_ceil(100));
        let x = self.x.saturating_sub(pad);
        let y = self.y.saturating_sub(pad);
        Rect {
            x,
            y,
            width: (self.right() + pad).min(full.width) - x,
            height: (self.bottom() + pad).min(full.height) - y,
        }
    }
}
#[derive(Clone)]
struct Snapshot {
    view: Value,
    full: Rect,
    pixels: Arc<Vec<u8>>,
    jpeg: Arc<str>,
    turn: u64,
}
fn decode(encoded: &str, full: Rect) -> Option<Vec<u8>> {
    let bytes = STANDARD.decode(encoded).ok()?;
    let mut decoder = JpegDecoder::new(ZCursor::new(&bytes));
    decoder.decode_headers().ok()?;
    if decoder.output_dimensions() != Some((full.width, full.height))
        || decoder.output_buffer_size() != Some(full.area() * 3)
    {
        return None;
    }
    decoder.decode().ok()
}
fn encode(data: &[u8], r: Rect) -> Option<String> {
    let mut out = vec![];
    jpeg_encoder::Encoder::new(&mut out, 92)
        .encode(
            data,
            r.width as u16,
            r.height as u16,
            jpeg_encoder::ColorType::Rgb,
        )
        .ok()?;
    Some(STANDARD.encode(out))
}
impl Snapshot {
    fn extract(&self, r: Rect) -> Value {
        if r.area() * 10 > self.full.area() * 6 {
            return json!({"box":self.full,"jpeg":&*self.jpeg});
        }
        let mut out = Vec::with_capacity(r.area() * 3);
        for y in r.y..r.bottom() {
            let i = 3 * (self.full.width * y + r.x);
            out.extend_from_slice(&self.pixels[i..i + r.width * 3]);
        }
        json!({"box":r,"jpeg":encode(&out,r)})
    }
}
struct Delta {
    count: usize,
    bounds: Option<Rect>,
}
struct Compare<'a> {
    a: &'a [u8],
    b: &'a [u8],
    full: Rect,
}
impl<'a> Compare<'a> {
    fn between(a: &'a Snapshot, b: &'a Snapshot) -> Self {
        Self {
            a: &a.pixels,
            b: &b.pixels,
            full: a.full,
        }
    }
    fn changed(&self, x: usize, y: usize, r: Rect) -> bool {
        let idx = 3 * (y * self.full.width + x);
        let peak = (idx..idx + 3)
            .map(|i| self.a[i].abs_diff(self.b[i]))
            .max()
            .unwrap();
        if peak < 16 {
            return false;
        }
        if peak >= 72 {
            return true;
        }
        let mut sums = [0i32; 3];
        let mut n = 0;
        for row in y.saturating_sub(1).max(r.y)..(y + 2).min(r.bottom()) {
            for col in x.saturating_sub(1).max(r.x)..(x + 2).min(r.right()) {
                let i = (row * self.full.width + col) * 3;
                for (c, s) in sums.iter_mut().enumerate() {
                    *s += self.a[i + c] as i32 - self.b[i + c] as i32;
                }
                n += 1;
            }
        }
        sums.iter().any(|s| s.abs() >= 16 * n)
    }
    fn diff(&self, r: Rect) -> Delta {
        let mut count = 0;
        let mut bounds = None;
        for y in r.y..r.bottom() {
            let i = (y * self.full.width + r.x) * 3;
            if self.a[i..i + r.width * 3] == self.b[i..i + r.width * 3] {
                continue;
            }
            for x in r.x..r.right() {
                if self.changed(x, y, r) {
                    bounds
                        .get_or_insert(Rect {
                            x,
                            y,
                            width: 1,
                            height: 1,
                        })
                        .include(x, y);
                    count += 1;
                }
            }
        }
        if count < 3.min(r.area()) {
            bounds = None;
        }
        Delta { count, bounds }
    }
    fn near(&self, x: f64, y: f64) -> usize {
        let (x, y) = (x.round() as usize, y.round() as usize);
        for yy in y.saturating_sub(1)..(y + 2).min(self.full.height) {
            for xx in x.saturating_sub(1)..(x + 2).min(self.full.width) {
                if self.changed(xx, yy, self.full) {
                    return 1;
                }
            }
        }
        0
    }
    fn paths(&self, inputs: &[Value]) -> Option<(Rect, f64, f64, usize)> {
        let (mut hits, mut samples, mut paths) = (0, 0, 0);
        let mut weakest = 1.0_f64;
        let mut area = None;
        for a in inputs.iter().filter(|a| a["op"] == "drag") {
            let points = a["points"].as_array()?;
            let mut prev = None;
            let (mut n, mut h, mut step) = (0, 0, 2.0);
            for p in points {
                let (x, y) = (p[0].as_u64()? as usize, p[1].as_u64()? as usize);
                if x >= self.full.width || y >= self.full.height {
                    return None;
                }
                area.get_or_insert(Rect {
                    x,
                    y,
                    width: 1,
                    height: 1,
                })
                .include(x, y);
                let (x, y) = (x as f64, y as f64);
                if let Some((u, v)) = prev {
                    let (dx, dy): (f64, f64) = (x - u, y - v);
                    let len = dx.hypot(dy);
                    while step <= len {
                        h += self.near(u + dx * step / len, v + dy * step / len);
                        n += 1;
                        step += 2.0;
                    }
                    step -= len;
                } else {
                    h += self.near(x, y);
                    n += 1;
                }
                prev = Some((x, y));
            }
            if step < 1.5 {
                let (x, y) = prev?;
                h += self.near(x, y);
                n += 1;
            }
            weakest = weakest.min(h as f64 / n as f64);
            hits += h;
            samples += n;
            paths += 1;
        }
        Some((
            area?.padded(self.full),
            hits as f64 / samples as f64,
            weakest,
            paths,
        ))
    }
}
#[derive(Clone, Default)]
pub struct Memory {
    current: Option<Snapshot>,
    best: Option<Snapshot>,
    alternative: Option<Snapshot>,
    recent: Vec<Snapshot>,
    region: Option<Rect>,
    reason: Value,
    returns: u32,
    undecoded: Option<(Value, Arc<str>)>,
    feedback: Value,
    pace: f64,
}
pub struct Observation {
    pub changed: bool,
    pub progress: bool,
    pub feedback: Value,
}
fn round(x: f64) -> f64 {
    (x * 1000.).round() / 1000.
}
impl Memory {
    /// A waiting planner needs the whole desktop, even if the last gesture
    /// tracked a small region. Reuse the pixels decoded by observe().
    pub fn same_screen(&self, previous: &Self) -> bool {
        match (&previous.current, &self.current) {
            (Some(a), Some(b)) if a.view == b.view => {
                Arc::ptr_eq(&a.pixels, &b.pixels)
                    || Compare::between(a, b).diff(a.full).bounds.is_none()
            }
            (None, None) => self.undecoded.is_some() && self.undecoded == previous.undecoded,
            _ => false,
        }
    }

    pub fn pace(&self) -> f64 {
        self.pace.max(1.)
    }
    pub fn needs_change(&self) -> bool {
        self.feedback["needsChange"] == true
    }
    pub fn observe(&mut self, frame: &Value, inputs: &[Value], turn: u64) -> Observation {
        let view = json!([
            frame["pid"],
            frame["displayID"],
            frame["width"],
            frame["height"],
            frame["token"]
        ]);
        let full = Rect {
            x: 0,
            y: 0,
            width: frame["width"].as_u64().unwrap_or(0) as usize,
            height: frame["height"].as_u64().unwrap_or(0) as usize,
        };
        let jpeg = frame["jpeg"].as_str().unwrap_or("");
        let previous = self.current.take().filter(|s| s.view == view);
        let changed = previous.as_ref().map_or_else(
            || {
                !self
                    .undecoded
                    .as_ref()
                    .is_some_and(|(v, last)| *v == view && &**last == jpeg)
            },
            |s| &*s.jpeg != jpeg,
        );
        let fallback = Observation {
            changed,
            progress: changed,
            feedback: Value::Null,
        };
        let pixels = previous
            .as_ref()
            .filter(|_| !changed)
            .map(|s| s.pixels.clone())
            .or_else(|| decode(jpeg, full).map(Arc::new));
        let Some(pixels) = pixels else {
            // An unsupported image can still be byte-for-byte identical.
            *self = Self {
                undecoded: Some((view, jpeg.into())),
                ..Default::default()
            };
            return fallback;
        };
        let next = Snapshot {
            view,
            pixels,
            full,
            jpeg: jpeg.into(),
            turn,
        };
        let Some(before) = previous else {
            *self = Self {
                current: Some(next.clone()),
                best: Some(next),
                ..Default::default()
            };
            return fallback;
        };
        let pair = Compare::between(&before, &next);
        if inputs.is_empty() {
            // Ignore timestamp changes, JPEG noise and blinking outside the
            // working area. A loaded page or other new evidence ends a wait.
            let diff = changed.then(|| pair.diff(self.region.unwrap_or(full)));
            let visible = diff.as_ref().is_some_and(|d| d.bounds.is_some());
            if visible {
                self.returns = 0;
                self.alternative = None;
                if !self.feedback.is_null() {
                    self.feedback["currentTurn"] = json!(turn);
                    self.feedback["changed"] = json!(true);
                    self.feedback["changedPixels"] = json!(diff.unwrap().count);
                    self.feedback["needsChange"] = json!(false);
                    self.feedback["returnedTo"] = Value::Null;
                    self.feedback["repeats"] = json!(0);
                }
            }
            self.current = Some(if changed {
                next
            } else {
                Snapshot {
                    turn: before.turn,
                    ..next
                }
            });
            return Observation {
                changed: visible,
                progress: visible,
                feedback: Value::Null,
            };
        }
        let paths = pair.paths(inputs);
        let region = if let Some((r, ..)) = paths {
            r
        } else {
            let all = pair.diff(full);
            if let Some(r) = self.region
                && inputs.iter().all(|a| a["op"] == "key")
            {
                if pair.diff(r).bounds.is_some() || all.count * 1000 < full.area() {
                    r
                } else {
                    full
                }
            } else {
                all.bounds.map_or(full, |b| b.padded(full))
            }
        };
        let diff = pair.diff(region);
        let changed = diff.bounds.is_some();
        let prior = if !changed {
            Some(&before)
        } else {
            self.recent.iter().find(|snap| {
                let d = Compare::between(snap, &next).diff(region);
                d.bounds.is_none() || (d.count * 2500 < region.area() && d.count * 10 < diff.count)
            })
        };
        let returned = prior.map(|s| s.turn);
        if returned.is_some() {
            self.returns += 1;
            if changed {
                self.alternative = Some(before.clone());
            }
        } else {
            // One genuinely new result is sufficient, even after an undo.
            self.returns = 0;
            self.alternative = None;
        }
        self.feedback = json!({"region":region,"changed":changed,"changedPixels":diff.count,"previousTurn":before.turn,"referenceTurn":self.best.as_ref().map(|b|b.turn),"currentTurn":turn,"returnedTo":returned,"repeats":self.returns,"needsChange":returned.is_some(),"retained":self.reason});
        if let Some((_, hit, weak, count)) = paths {
            self.pace = round(
                (self.pace()
                    + if hit < 0.7 {
                        0.45
                    } else if hit > 0.88 {
                        -0.2
                    } else {
                        0.
                    })
                .clamp(1., 2.2),
            );
            self.feedback["pathCoverage"] = json!(round(hit));
            self.feedback["weakestPath"] = json!(round(weak));
            self.feedback["pathCount"] = json!(count);
            self.feedback["inputPace"] = json!(self.pace);
        }
        self.region = Some(region);
        self.recent.insert(0, before);
        self.recent.truncate(8);
        self.current = Some(next);
        Observation {
            changed,
            progress: changed && returned.is_none(),
            feedback: self.feedback.clone(),
        }
    }
    pub fn assess(&mut self, report: &Value) -> Option<u64> {
        if report["better"] == "current" {
            self.best = self.current.clone();
            self.reason = report["evidence"].clone();
        }
        self.best.as_ref().map(|b| b.turn)
    }
    pub fn evidence(&self) -> Value {
        let (Some(r), Some(best), Some(now)) =
            (self.region, self.best.as_ref(), self.current.as_ref())
        else {
            return Value::Null;
        };
        let mut feedback = self.feedback.clone();
        feedback["referenceTurn"] = json!(best.turn);
        feedback["retained"] = self.reason.clone();
        let mut out = json!({"feedback":feedback,"reference":best.extract(r)});
        if let Some(alt) = &self.alternative
            && alt.turn != best.turn
        {
            out["alternative"] = alt.extract(r);
        }
        if r.area() * 4 < now.full.area() {
            out["detail"] = now.extract(r);
        }
        out
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn panel(x: usize, pid: usize) -> Value {
        let r = Rect {
            x: 0,
            y: 0,
            width: 224,
            height: 144,
        };
        let mut rgb = vec![255; r.area() * 3];
        for y in 68..92 {
            let i = 3 * (y * r.width + x);
            rgb[i..i + 27].fill(0);
        }
        json!({"width":r.width,"height":r.height,"pid":pid,"displayID":1,"jpeg":encode(&rgb,r)})
    }
    #[test]
    fn wait_detects_small_changes_outside_the_last_gesture() {
        let mut original = Memory::default();
        original.observe(&panel(34, 1), &[], 1);
        let drag = json!({"op":"drag","points":[[38,80],[70,80],[104,80]]});
        original.observe(&panel(100, 1), &[drag], 2);
        let snapshot = original.current.as_ref().unwrap();
        let mut pixels = snapshot.pixels.as_ref().clone();
        // A tiny indicator near the top right, outside the drag's region.
        for y in 4..8 {
            let i = 3 * (y * snapshot.full.width + 212);
            pixels[i..i + 12].fill(0);
        }
        let mut frame = panel(100, 1);
        frame["jpeg"] = json!(encode(&pixels, snapshot.full));
        let mut candidate = original.clone();
        assert!(!candidate.observe(&frame, &[], 3).changed);
        assert!(!candidate.same_screen(&original));
    }

    #[test]
    fn wait_ignores_jpeg_noise_but_not_a_new_surface_or_unknown_frame() {
        let mut original = Memory::default();
        original.observe(&panel(34, 1), &[], 1);
        let snapshot = original.current.as_ref().unwrap();
        let mut frame = panel(34, 1);
        let mut pixels = snapshot.pixels.as_ref().clone();
        pixels[..3 * snapshot.full.width * 16].fill(251);
        frame["jpeg"] = json!(encode(&pixels, snapshot.full));
        assert_ne!(frame["jpeg"], panel(34, 1)["jpeg"]);
        let mut candidate = original.clone();
        candidate.observe(&frame, &[], 2);
        assert!(candidate.same_screen(&original));
        frame["token"] = json!("new-window");
        candidate.observe(&frame, &[], 3);
        assert!(!candidate.same_screen(&original));
        frame["jpeg"] = json!("invalid");
        candidate.observe(&frame, &[], 4);
        assert!(!candidate.same_screen(&original));
        let unknown = candidate.clone();
        candidate.observe(&frame, &[], 5);
        assert!(candidate.same_screen(&unknown));
        frame["jpeg"] = json!("other-invalid");
        candidate.observe(&frame, &[], 6);
        assert!(!candidate.same_screen(&unknown));
    }

    #[test]
    fn checkpoints_follow_reversals_not_apps() {
        let mut m = Memory::default();
        let drag = json!({"op":"drag","points":[[38,80],[70,80],[104,80]]});
        let key = json!({"op":"key","key":"left"});
        m.observe(&panel(34, 1), &[], 1);
        let report = m.observe(&panel(100, 1), std::slice::from_ref(&drag), 2);
        assert!(report.progress && m.pace() > 1.0);
        assert_eq!(m.assess(&json!({"better":"current"})), Some(2));
        let report = m.observe(&panel(34, 1), std::slice::from_ref(&key), 3);
        assert_eq!(report.feedback["returnedTo"], 1);
        let e = m.evidence();
        assert_ne!(e["detail"]["jpeg"], e["reference"]["jpeg"]);
        m.observe(&panel(100, 1), std::slice::from_ref(&drag), 4);
        m.observe(&panel(34, 1), &[key], 5);
        assert!(m.needs_change());
        let novel = m.observe(&panel(80, 1), &[drag], 6);
        assert!(novel.progress && !m.needs_change());
        assert_eq!(novel.feedback["repeats"], 0);
        m.observe(&panel(34, 2), &[], 7);
        assert!(m.evidence().is_null() && !m.needs_change());
    }
}
