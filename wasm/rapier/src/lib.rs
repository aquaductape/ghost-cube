use rapier3d::prelude::*;

mod convex_dispatcher;

pub struct World {
    physics: PhysicsWorld,
    output: [f32; 4],
}

fn groups(packed: u32) -> InteractionGroups {
    InteractionGroups::new(
        Group::from_bits_retain(packed >> 16),
        Group::from_bits_retain(packed & 0xffff),
        InteractionTestMode::And,
    )
}

fn rule(rule: u32) -> CoefficientCombineRule {
    match rule {
        0 => CoefficientCombineRule::Average,
        1 => CoefficientCombineRule::Min,
        2 => CoefficientCombineRule::Multiply,
        _ => CoefficientCombineRule::Max,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn world_new(x: f32, y: f32, z: f32) -> *mut World {
    let mut physics = convex_dispatcher::new_world();
    physics.gravity = Vector::new(x, y, z);
    Box::into_raw(Box::new(World {
        physics,
        output: [0.0; 4],
    }))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn world_free(world: *mut World) {
    // The bridge hands back the allocation from world_new exactly once.
    unsafe { drop(Box::from_raw(world)) };
}

#[unsafe(no_mangle)]
pub extern "C" fn world_step(world: &mut World) {
    world.physics.step();
}

#[unsafe(no_mangle)]
pub extern "C" fn world_set_timestep(world: &mut World, dt: f32) {
    world.physics.integration_parameters.dt = dt;
}

#[unsafe(no_mangle)]
pub extern "C" fn world_set_solver_iterations(world: &mut World, count: u32) {
    world.physics.integration_parameters.num_solver_iterations = count as usize;
}

#[unsafe(no_mangle)]
pub extern "C" fn world_set_internal_pgs_iterations(world: &mut World, count: u32) {
    world
        .physics
        .integration_parameters
        .num_internal_pgs_iterations = count as usize;
}

#[unsafe(no_mangle)]
pub extern "C" fn create_body(
    world: &mut World,
    kind: u32,
    x: f32,
    y: f32,
    z: f32,
    rx: f32,
    ry: f32,
    rz: f32,
    rw: f32,
    linear_damping: f32,
    angular_damping: f32,
    can_sleep: bool,
    ccd: bool,
) -> u32 {
    let body_type = match kind {
        1 => RigidBodyType::KinematicPositionBased,
        2 => RigidBodyType::Fixed,
        _ => RigidBodyType::Dynamic,
    };
    let body = RigidBodyBuilder::new(body_type)
        .pose(Pose::from_parts(
            Vector::new(x, y, z),
            Rotation::from_xyzw(rx, ry, rz, rw),
        ))
        .linear_damping(linear_damping)
        .angular_damping(angular_damping)
        .can_sleep(can_sleep)
        .ccd_enabled(ccd)
        // Match how the upstream JS descriptor supplies its zero additional mass.
        .additional_mass_properties(MassProperties::with_principal_inertia_frame(
            Vector::ZERO.into(),
            0.0,
            Vector::ZERO,
            Rotation::IDENTITY,
        ));
    world.physics.bodies.insert(body.build()).into_raw_parts().0
}

#[unsafe(no_mangle)]
pub extern "C" fn allocate_points(count: usize) -> *mut f32 {
    Box::into_raw(vec![0.0f32; count].into_boxed_slice()) as *mut f32
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn hull_shape(points: *mut f32, count: usize) -> *mut SharedShape {
    // Take ownership of the float buffer created by allocate_points.
    let points = unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(points, count)) };
    let vertices: Vec<_> = points.chunks(3).map(Vector::from_slice).collect();
    SharedShape::convex_hull(&vertices)
        .map_or(std::ptr::null_mut(), |shape| Box::into_raw(Box::new(shape)))
}

#[unsafe(no_mangle)]
pub extern "C" fn cuboid_shape(x: f32, y: f32, z: f32) -> *mut SharedShape {
    Box::into_raw(Box::new(SharedShape::cuboid(x, y, z)))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn create_collider(
    world: &mut World,
    body: u32,
    shape: *mut SharedShape,
    x: f32,
    y: f32,
    z: f32,
    rx: f32,
    ry: f32,
    rz: f32,
    rw: f32,
    friction: f32,
    friction_rule: u32,
    restitution: f32,
    restitution_rule: u32,
    density: f32,
    collision_groups: u32,
) -> u32 {
    // The bridge transfers its one owned reference when attaching the collider.
    let shape = unsafe { *Box::from_raw(shape) };
    let collider = ColliderBuilder::new(shape)
        .position(Pose::from_parts(
            Vector::new(x, y, z),
            Rotation::from_xyzw(rx, ry, rz, rw),
        ))
        .friction(friction)
        .friction_combine_rule(rule(friction_rule))
        .restitution(restitution)
        .restitution_combine_rule(rule(restitution_rule))
        .density(density)
        .collision_groups(groups(collision_groups))
        .solver_groups(groups(u32::MAX))
        .contact_force_event_threshold(0.0)
        .build();
    let body = RigidBodyHandle::from_raw_parts(body, 0);
    world
        .physics
        .colliders
        .insert_with_parent(collider, body, &mut world.physics.bodies)
        .into_raw_parts()
        .0
}

#[unsafe(no_mangle)]
pub extern "C" fn body_get(world: &mut World, id: u32, kind: u32) -> *const f32 {
    let body = &world.physics.bodies[RigidBodyHandle::from_raw_parts(id, 0)];
    world.output = match kind {
        1 => body.rotation().to_array(),
        2 => body.linvel().extend(0.0).to_array(),
        3 => body.angvel().extend(0.0).to_array(),
        _ => body.translation().extend(0.0).to_array(),
    };
    world.output.as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn body_set(
    world: &mut World,
    id: u32,
    kind: u32,
    x: f32,
    y: f32,
    z: f32,
    w: f32,
    wake_up: bool,
) {
    let body = &mut world.physics.bodies[RigidBodyHandle::from_raw_parts(id, 0)];
    match kind {
        0 => {
            let rotation = Rotation::from_xyzw(x, y, z, w);
            if rotation.length_squared() > 0.0 {
                body.set_rotation(rotation.normalize(), wake_up);
            }
        }
        1 => body.set_linvel(Vector::new(x, y, z), wake_up),
        2 => body.set_angvel(Vector::new(x, y, z), wake_up),
        3 => body.set_gravity_scale(x, wake_up),
        4 => body.set_linear_damping(x),
        5 => body.set_angular_damping(x),
        _ => body.wake_up(true),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn collider_set_friction(world: &mut World, id: u32, friction: f32) {
    world.physics.colliders[ColliderHandle::from_raw_parts(id, 0)].set_friction(friction);
}

#[unsafe(no_mangle)]
pub extern "C" fn collider_set_groups(world: &mut World, id: u32, packed: u32) {
    world.physics.colliders[ColliderHandle::from_raw_parts(id, 0)]
        .set_collision_groups(groups(packed));
}
