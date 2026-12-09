// Ordered contact resolution for the repair worker. Keep the pair order and
// binary64 arithmetic in sync with the JavaScript fallback in repair-planner.ts.
type Vec3 = [f64; 3];
type Projection = [f64; 5];

const RUBBLE: u8 = 0;
const CLIMBING: u8 = 1;
const DOCKING: u8 = 2;
const SEATED: u8 = 3;

#[link(wasm_import_module = "math")]
unsafe extern "C" {
    // Match the same engine's Math.hypot rounding on the few correction paths
    // that need it. Broadphase, projection, and the rest of each pass stay here.
    fn hypot2(x: f64, y: f64) -> f64;
    fn hypot3(x: f64, y: f64, z: f64) -> f64;
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Body {
    pos: Vec3,
    vel: Vec3,
    dock: Vec3,
    radius: f64,
    min_y: f64,
    outward: [f64; 2],
    state: u8,
    in_place: u8,
    woke: u8,
    blocked: u8,
}

#[derive(Default)]
struct Hull {
    data: Vec<Vec3>,
    vertices: usize,
    normals: usize,
    revision: u32,
}

impl Hull {
    fn vertices(&self) -> &[Vec3] {
        &self.data[..self.vertices]
    }
    fn normals(&self) -> &[Vec3] {
        &self.data[self.vertices..self.vertices + self.normals]
    }
    fn edges(&self) -> &[Vec3] {
        &self.data[self.vertices + self.normals..]
    }
}

#[derive(Default)]
struct Pair {
    revisions: [u32; 2],
    axes: Vec<Projection>,
    last_separator: Option<usize>,
    complete: bool,
}

pub struct Solver {
    bodies: Vec<Body>,
    hulls: Vec<Hull>,
    order: Vec<u32>,
    pairs: Vec<Pair>,
    dirty: Vec<u8>,
    next_dirty: Vec<u8>,
}

#[unsafe(no_mangle)]
pub extern "C" fn create(count: usize) -> *mut Solver {
    Box::into_raw(Box::new(Solver {
        bodies: vec![Body::default(); count],
        hulls: (0..count).map(|_| Hull::default()).collect(),
        order: vec![0; count],
        pairs: (0..count * count).map(|_| Pair::default()).collect(),
        dirty: vec![0; count],
        next_dirty: vec![0; count],
    }))
}

#[unsafe(no_mangle)]
pub extern "C" fn bodies(solver: &mut Solver) -> *mut u8 {
    solver.bodies.as_mut_ptr().cast()
}

#[unsafe(no_mangle)]
pub extern "C" fn body_stride() -> usize {
    std::mem::size_of::<Body>()
}

#[unsafe(no_mangle)]
pub extern "C" fn body_flags_offset() -> usize {
    std::mem::offset_of!(Body, state)
}

#[unsafe(no_mangle)]
pub extern "C" fn order(solver: &mut Solver) -> *mut u32 {
    solver.order.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn hull(
    solver: &mut Solver,
    i: usize,
    vertices: usize,
    normals: usize,
    edges: usize,
) -> *mut Vec3 {
    let hull = &mut solver.hulls[i];
    hull.revision += 1;
    hull.vertices = vertices;
    hull.normals = normals;
    hull.data.resize(vertices + normals + edges, [0.0; 3]);
    hull.data.as_mut_ptr()
}

#[inline]
fn add(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
#[inline]
fn sub(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
#[inline]
fn scale(v: Vec3, f: f64) -> Vec3 {
    [v[0] * f, v[1] * f, v[2] * f]
}
#[inline]
fn dot(a: Vec3, b: Vec3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
#[inline]
fn length(v: Vec3) -> f64 {
    unsafe { hypot3(v[0], v[1], v[2]) }
}
#[inline]
fn length_xz(x: f64, z: f64) -> f64 {
    unsafe { hypot2(x, z) }
}
#[inline]
fn norm(v: Vec3, sq: f64) -> Vec3 {
    scale(v, 1.0 / sq.sqrt())
}

#[inline]
fn overlap(p: Projection, d: Vec3, margin: f64) -> (f64, f64) {
    let offset = d[0] * p[0] + d[1] * p[1] + d[2] * p[2];
    (p[3] + offset + margin, p[4] - offset + margin)
}

fn extent(vertices: &[Vec3], axis: Vec3) -> (f64, f64) {
    let mut min = f64::INFINITY;
    let mut max = f64::NEG_INFINITY;
    for v in vertices {
        let p = dot(*v, axis);
        if p < min {
            min = p;
        }
        if p > max {
            max = p;
        }
    }
    (min, max)
}

#[inline]
fn project(a: &[Vec3], b: &[Vec3], axis: Vec3) -> Projection {
    let (amin, amax) = extent(a, axis);
    let (bmin, bmax) = extent(b, axis);
    [axis[0], axis[1], axis[2], bmax - amin, amax - bmin]
}

struct Best {
    depth: f64,
    axis: Vec3,
}
impl Best {
    #[inline]
    fn test(&mut self, projection: Projection, d: Vec3, margin: f64) -> bool {
        let (positive, negative) = overlap(projection, d, margin);
        if positive <= 0.0 || negative <= 0.0 {
            return false;
        }
        let (value, sign) = if positive <= negative {
            (positive, 1.0)
        } else {
            (negative, -1.0)
        };
        if value < self.depth {
            self.depth = value;
            self.axis = scale([projection[0], projection[1], projection[2]], sign);
        }
        true
    }

    fn translation(&self) -> Option<Vec3> {
        (self.depth != f64::INFINITY).then(|| scale(self.axis, self.depth))
    }
}

fn separate(
    a: &Hull,
    b: &Hull,
    delta: Vec3,
    sq: f64,
    margin: f64,
    pair: &mut Pair,
) -> Option<Vec3> {
    let revisions = [a.revision, b.revision];
    if pair.revisions != revisions {
        pair.axes.clear();
        pair.last_separator = None;
        pair.complete = false;
        pair.revisions = revisions;
    }
    if let Some(i) = pair.last_separator {
        let (positive, negative) = overlap(pair.axes[i], delta, margin);
        if positive <= 0.0 || negative <= 0.0 {
            return None;
        }
    }
    let av = a.vertices();
    let bv = b.vertices();
    let mut center_separated = false;
    if sq > 1e-8 {
        let (positive, negative) = overlap(project(av, bv, norm(delta, sq)), delta, margin);
        center_separated = positive <= 0.0 || negative <= 0.0;
        // Try to cache a fixed separating axis on the first close encounter.
        // The center direction changes as the pieces slide.
        if center_separated && (!pair.axes.is_empty() || pair.complete) {
            return None;
        }
    }

    let mut best = Best {
        depth: f64::INFINITY,
        axis: [0.0; 3],
    };
    for (i, &projection) in pair.axes.iter().enumerate() {
        if !best.test(projection, delta, margin) {
            pair.last_separator = Some(i);
            return None;
        }
    }
    if !pair.complete {
        let mut remaining_cached = pair.axes.len();
        let mut test = |axis| {
            if remaining_cached > 0 {
                remaining_cached -= 1;
                return true;
            }
            let projection = project(av, bv, axis);
            let hit = best.test(projection, delta, margin);
            if !hit {
                pair.last_separator = Some(pair.axes.len());
            }
            pair.axes.push(projection);
            hit
        };
        for &axis in a.normals().iter().chain(b.normals()) {
            if !test(axis) {
                return None;
            }
        }
        for &u in a.edges() {
            for &v in b.edges() {
                let axis = [
                    u[1] * v[2] - u[2] * v[1],
                    u[2] * v[0] - u[0] * v[2],
                    u[0] * v[1] - u[1] * v[0],
                ];
                let squared = dot(axis, axis);
                if squared >= 1e-10 && !test(norm(axis, squared)) {
                    return None;
                }
            }
        }
        pair.complete = true;
    }
    if center_separated {
        None
    } else {
        best.translation()
    }
}

#[inline]
fn max_zero(x: f64) -> f64 {
    if x > 0.0 { x } else { 0.0 }
}
#[inline]
fn clamp(x: f64, low: f64, high: f64) -> f64 {
    if x < low {
        low
    } else if x > high {
        high
    } else {
        x
    }
}

#[inline]
fn move_body(body: &mut Body, delta: Vec3, floor: f64) {
    let mut pos = add(body.pos, delta);
    if pos[1] + body.min_y < floor {
        pos[1] = floor - body.min_y;
    }
    body.pos = pos;
}

#[inline]
fn push_floor(
    body: &mut Body,
    other: Vec3,
    [mut dx, mut dy, mut dz]: Vec3,
    floor: f64,
    first_pass: bool,
) {
    let rubble = body.state == RUBBLE;
    if rubble {
        body.woke = 1;
    }
    if body.pos[1] + body.min_y <= floor + 0.045 && dy < 0.0 {
        let len = length([dx, dy, dz]);
        if dy < -0.35 * len {
            let horizontal = length_xz(dx, dz);
            if horizontal > 0.20 * len {
                let slide = (len * 1.35).min(len / (horizontal / len));
                dx = (dx / horizontal) * slide;
                dz = (dz / horizontal) * slide;
            } else {
                let [mut x, _, mut z] = body.pos;
                let mut dist = length_xz(x, z);
                if dist < 0.12 {
                    x = body.pos[0] - other[0];
                    z = body.pos[2] - other[2];
                    dist = length_xz(x, z);
                }
                let [out_x, out_z] = if dist > 0.10 {
                    [x / dist, z / dist]
                } else {
                    body.outward
                };
                dx = out_x * len * 1.25;
                dz = out_z * len * 1.25;
            }
            dy = 0.0;
        }
    }
    move_body(body, [dx, dy, dz], floor);
    if rubble && first_pass {
        body.vel[0] = clamp(body.vel[0] + dx * 10.0, -6.0, 6.0);
        body.vel[2] = clamp(body.vel[2] + dz * 10.0, -6.0, 6.0);
        if dy > 0.0 {
            body.vel[1] = clamp(body.vel[1] + dy * 8.0, -4.0, 4.0);
        }
    }
}

#[inline]
fn resolve(a: &mut Body, b: &mut Body, mtv: Vec3, floor: f64, first: bool) -> (u8, u8) {
    let sa = a.state;
    let sb = b.state;
    if sa == SEATED {
        push_floor(b, a.pos, scale(mtv, -1.0), floor, first);
        return (0, 1);
    }
    if sb == SEATED {
        push_floor(a, b.pos, mtv, floor, first);
        return (1, 0);
    }
    if sa == DOCKING && sb == DOCKING {
        move_body(a, scale(mtv, 0.5), floor);
        move_body(b, scale(mtv, -0.5), floor);
    } else if sa == DOCKING {
        push_floor(b, a.pos, scale(mtv, -1.0), floor, first);
        return (0, 1);
    } else if sb == DOCKING {
        push_floor(a, b.pos, mtv, floor, first);
        return (1, 0);
    } else if sa == CLIMBING && sb == RUBBLE {
        let len = if b.pos[1] + b.min_y <= floor + 0.045 && mtv[1] > 0.0 {
            length(mtv)
        } else {
            0.0
        };
        let down = -mtv[1] < -0.35 * len && len > 0.0;
        push_floor(b, a.pos, scale(mtv, -0.92), floor, first);
        let nudge = if down {
            [mtv[0] * 0.15, mtv[1].max(len * 0.45), mtv[2] * 0.15]
        } else {
            scale(mtv, 0.08)
        };
        move_body(a, nudge, floor);
    } else if sb == CLIMBING && sa == RUBBLE {
        let len = if a.pos[1] + a.min_y <= floor + 0.045 && mtv[1] < 0.0 {
            length(mtv)
        } else {
            0.0
        };
        let down = mtv[1] < -0.35 * len && len > 0.0;
        push_floor(a, b.pos, scale(mtv, 0.92), floor, first);
        let nudge = if down {
            [-mtv[0] * 0.15, (-mtv[1]).max(len * 0.45), -mtv[2] * 0.15]
        } else {
            scale(mtv, -0.08)
        };
        move_body(b, nudge, floor);
    } else if sa == CLIMBING && sb == CLIMBING {
        let fraction_a = if b.blocked != 0 { 0.05 } else { 0.22 };
        let fraction_b = 1.0 - fraction_a;
        move_body(a, scale(mtv, fraction_a), floor);
        move_body(b, scale(mtv, -fraction_b), floor);
    } else {
        a.woke = 1;
        b.woke = 1;
        let dy = a.pos[1] - b.pos[1];
        let fraction_a = if dy.abs() > 0.22 {
            if dy > 0.0 { 0.78 } else { 0.22 }
        } else {
            0.50
        };
        let fraction_b = 1.0 - fraction_a;
        move_body(
            a,
            [
                mtv[0] * fraction_a,
                max_zero(mtv[1] * fraction_a),
                mtv[2] * fraction_a,
            ],
            floor,
        );
        move_body(
            b,
            [
                -mtv[0] * fraction_b,
                max_zero(-mtv[1] * fraction_b),
                -mtv[2] * fraction_b,
            ],
            floor,
        );
    }
    (1, 1)
}

#[unsafe(no_mangle)]
pub extern "C" fn sweep(solver: &mut Solver, passes: u32, floor: f64) {
    let Solver {
        bodies,
        hulls,
        order,
        pairs,
        dirty,
        next_dirty,
    } = solver;
    let count = order.len();
    dirty.fill(1);
    // Apply each correction before testing the next pair. The order matters
    // when several moving pieces are pushing against the same neighbor.
    for pass in 0..passes {
        next_dirty.fill(0);
        let mut hit = false;
        for (rank_a, &index_a) in order.iter().enumerate() {
            let a = index_a as usize;
            let sa = bodies[a].state;
            let radius = bodies[a].radius;
            let is_dirty = dirty[a] != 0;
            for rank_b in rank_a + 1..count {
                let b = order[rank_b] as usize;
                if !is_dirty && dirty[b] == 0 {
                    continue;
                }
                let sb = bodies[b].state;
                if (sa == SEATED && sb >= DOCKING)
                    || (sb == SEATED && sa >= DOCKING)
                    || (sa == DOCKING
                        && sb == DOCKING
                        && (bodies[a].in_place == 0 || bodies[b].in_place == 0))
                    || (sa == RUBBLE && sb == RUBBLE && bodies[a].woke == 0 && bodies[b].woke == 0)
                {
                    continue;
                }

                let delta = sub(bodies[b].pos, bodies[a].pos);
                let sq = dot(delta, delta);
                let bound = radius + bodies[b].radius;
                let margin = if (sa == CLIMBING && sb == SEATED) || (sb == CLIMBING && sa == SEATED)
                {
                    let climber = &bodies[if sa == CLIMBING { a } else { b }];
                    let to_dock = sub(climber.dock, climber.pos);
                    if dot(to_dock, to_dock) < 0.34 * 0.34 {
                        0.003
                    } else {
                        0.010
                    }
                } else if (sa == RUBBLE && sb == RUBBLE) || (sa == DOCKING && sb == DOCKING) {
                    0.0
                } else if sa == RUBBLE || sb == RUBBLE {
                    0.004
                } else {
                    0.010
                };
                let limit = bound + margin + 0.025;
                if sq > limit * limit {
                    continue;
                }
                if let Some(mtv) = separate(
                    &hulls[a],
                    &hulls[b],
                    delta,
                    sq,
                    margin,
                    &mut pairs[rank_a * count + rank_b],
                ) {
                    hit = true;
                    let (body_a, body_b) = if a < b {
                        let (head, tail) = bodies.split_at_mut(b);
                        (&mut head[a], &mut tail[0])
                    } else {
                        let (head, tail) = bodies.split_at_mut(a);
                        (&mut tail[0], &mut head[b])
                    };
                    let (changed_a, changed_b) = resolve(body_a, body_b, mtv, floor, pass == 0);
                    next_dirty[a] |= changed_a;
                    next_dirty[b] |= changed_b;
                }
            }
        }
        if !hit {
            break;
        }
        std::mem::swap(dirty, next_dirty);
    }
}
