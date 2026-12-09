import init from '../../wasm/rapier/rapier.wasm?init';

interface Vector { x: number; y: number; z: number; }
interface Quaternion extends Vector { w: number; }

const enum BodyType { Dynamic, KinematicPositionBased, Fixed }
const enum BodyProperty { Translation, Rotation, LinearVelocity, AngularVelocity }
const enum BodyCommand {
  Rotation, LinearVelocity, AngularVelocity, GravityScale, LinearDamping, AngularDamping, WakeUp,
}

// Describes the Rust exports in wasm/rapier/src/lib.rs.
interface RapierWasm {
  memory: WebAssembly.Memory;
  world_new(x: number, y: number, z: number): number;
  world_free(world: number): void;
  world_step(world: number): void;
  world_set_timestep(world: number, dt: number): void;
  world_set_solver_iterations(world: number, count: number): void;
  world_set_internal_pgs_iterations(world: number, count: number): void;
  create_body(world: number, kind: BodyType, x: number, y: number, z: number,
    rx: number, ry: number, rz: number, rw: number, linearDamping: number, angularDamping: number,
    canSleep: number, ccdEnabled: number): number;
  allocate_points(count: number): number;
  hull_shape(points: number, count: number): number;
  cuboid_shape(x: number, y: number, z: number): number;
  create_collider(world: number, body: number, shape: number, x: number, y: number, z: number,
    rx: number, ry: number, rz: number, rw: number, friction: number, frictionRule: number,
    restitution: number, restitutionRule: number, density: number, collisionGroups: number): number;
  body_get(world: number, body: number, property: BodyProperty): number;
  body_set(world: number, body: number, command: BodyCommand,
    x: number, y: number, z: number, w: number, wake: number): void;
  collider_set_friction(world: number, collider: number, friction: number): void;
  collider_set_groups(world: number, collider: number, packed: number): void;
}

const { exports } = await init();
const raw = exports as unknown as RapierWasm;

const zero = { x: 0, y: 0, z: 0 };
const identity = { ...zero, w: 1 };

export enum CoefficientCombineRule { Average, Min, Multiply, Max }

export class RigidBodyDesc {
  translation: Vector = zero;
  rotation: Quaternion = identity;
  linearDamping = 0;
  angularDamping = 0;
  canSleep = true;
  ccdEnabled = false;

  private constructor(readonly kind: BodyType) {}

  static dynamic(): RigidBodyDesc { return new RigidBodyDesc(BodyType.Dynamic); }
  static kinematicPositionBased(): RigidBodyDesc { return new RigidBodyDesc(BodyType.KinematicPositionBased); }
  static fixed(): RigidBodyDesc { return new RigidBodyDesc(BodyType.Fixed); }

  setTranslation(x: number, y: number, z: number): this { this.translation = { x, y, z }; return this; }
  setRotation(rotation: Quaternion): this { this.rotation = rotation; return this; }
  setLinearDamping(damping: number): this { this.linearDamping = damping; return this; }
  setAngularDamping(damping: number): this { this.angularDamping = damping; return this; }
  setCanSleep(canSleep: boolean): this { this.canSleep = canSleep; return this; }
  setCcdEnabled(ccdEnabled: boolean): this { this.ccdEnabled = ccdEnabled; return this; }
}

export class ColliderDesc {
  translation: Vector = zero;
  rotation: Quaternion = identity;
  friction = 0.5;
  frictionRule = CoefficientCombineRule.Average;
  restitution = 0;
  restitutionRule = CoefficientCombineRule.Average;
  density = 1;
  collisionGroups = 0xffffffff;

  private constructor(private shape: number) {}

  takeShape(): number {
    if (!this.shape) throw new Error('Collider shape was already attached');
    const shape = this.shape;
    this.shape = 0;
    return shape;
  }

  static convexHull(points: Float32Array): ColliderDesc | null {
    const pointer = raw.allocate_points(points.length);
    new Float32Array(raw.memory.buffer, pointer, points.length).set(points);
    const shape = raw.hull_shape(pointer, points.length);
    return shape ? new ColliderDesc(shape) : null;
  }

  static cuboid(x: number, y: number, z: number): ColliderDesc {
    return new ColliderDesc(raw.cuboid_shape(x, y, z));
  }

  setTranslation(x: number, y: number, z: number): this { this.translation = { x, y, z }; return this; }
  setRotation(rotation: Quaternion): this { this.rotation = rotation; return this; }
  setFriction(friction: number): this { this.friction = friction; return this; }
  setFrictionCombineRule(rule: CoefficientCombineRule): this { this.frictionRule = rule; return this; }
  setRestitution(restitution: number): this { this.restitution = restitution; return this; }
  setRestitutionCombineRule(rule: CoefficientCombineRule): this { this.restitutionRule = rule; return this; }
  setDensity(density: number): this { this.density = density; return this; }
  setCollisionGroups(groups: number): this { this.collisionGroups = groups; return this; }
}

export class RigidBody {
  constructor(private readonly world: number, readonly handle: number) {}

  private read(kind: BodyProperty): Float32Array {
    const pointer = raw.body_get(this.world, this.handle, kind);
    return new Float32Array(raw.memory.buffer, pointer, 4);
  }

  translation(): Vector { const [x, y, z] = this.read(BodyProperty.Translation); return { x, y, z }; }
  rotation(): Quaternion { const [x, y, z, w] = this.read(BodyProperty.Rotation); return { x, y, z, w }; }
  linvel(): Vector { const [x, y, z] = this.read(BodyProperty.LinearVelocity); return { x, y, z }; }
  angvel(): Vector { const [x, y, z] = this.read(BodyProperty.AngularVelocity); return { x, y, z }; }

  setRotation({ x, y, z, w }: Quaternion, wake = false): void {
    raw.body_set(this.world, this.handle, BodyCommand.Rotation, x, y, z, w, +wake);
  }
  setLinvel({ x, y, z }: Vector, wake = false): void {
    raw.body_set(this.world, this.handle, BodyCommand.LinearVelocity, x, y, z, 0, +wake);
  }
  setAngvel({ x, y, z }: Vector, wake = false): void {
    raw.body_set(this.world, this.handle, BodyCommand.AngularVelocity, x, y, z, 0, +wake);
  }
  setGravityScale(factor: number, wake = false): void {
    raw.body_set(this.world, this.handle, BodyCommand.GravityScale, factor, 0, 0, 0, +wake);
  }
  setLinearDamping(damping: number): void {
    raw.body_set(this.world, this.handle, BodyCommand.LinearDamping, damping, 0, 0, 0, 0);
  }
  setAngularDamping(damping: number): void {
    raw.body_set(this.world, this.handle, BodyCommand.AngularDamping, damping, 0, 0, 0, 0);
  }
  wakeUp(): void {
    raw.body_set(this.world, this.handle, BodyCommand.WakeUp, 0, 0, 0, 0, 0);
  }
}

export class Collider {
  constructor(private readonly world: number, readonly handle: number) {}
  setFriction(friction: number): void { raw.collider_set_friction(this.world, this.handle, friction); }
  setCollisionGroups(groups: number): void { raw.collider_set_groups(this.world, this.handle, groups); }
}

export class World {
  private readonly pointer: number;

  constructor({ x, y, z }: Vector) { this.pointer = raw.world_new(x, y, z); }
  set timestep(dt: number) { raw.world_set_timestep(this.pointer, dt); }
  set numSolverIterations(count: number) { raw.world_set_solver_iterations(this.pointer, count); }
  set numInternalPgsIterations(count: number) { raw.world_set_internal_pgs_iterations(this.pointer, count); }
  step(): void { raw.world_step(this.pointer); }
  free(): void { raw.world_free(this.pointer); }

  createRigidBody(desc: RigidBodyDesc): RigidBody {
    const { translation: t, rotation: r } = desc;
    return new RigidBody(this.pointer, raw.create_body(
      this.pointer, desc.kind, t.x, t.y, t.z, r.x, r.y, r.z, r.w,
      desc.linearDamping, desc.angularDamping, +desc.canSleep, +desc.ccdEnabled,
    ));
  }

  createCollider(desc: ColliderDesc, body: RigidBody): Collider {
    const { translation: t, rotation: r } = desc;
    return new Collider(this.pointer, raw.create_collider(
      this.pointer, body.handle, desc.takeShape(), t.x, t.y, t.z, r.x, r.y, r.z, r.w,
      desc.friction, desc.frictionRule, desc.restitution, desc.restitutionRule,
      desc.density, desc.collisionGroups,
    ));
  }
}
