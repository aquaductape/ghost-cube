use parry3d::math::{Pose, Real, Vector};
use parry3d::query::details::{
    NonlinearShapeCastMode, NormalConstraints, cast_shapes_nonlinear_support_map_support_map,
    cast_shapes_support_map_support_map, closest_points_support_map_support_map,
    contact_manifold_cuboid_cuboid_shapes, contact_manifold_pfm_pfm,
    contact_support_map_support_map, distance_cuboid_cuboid, distance_support_map_support_map,
    intersection_test_cuboid_cuboid, intersection_test_support_map_support_map,
};
use parry3d::query::{
    ClosestPoints, Contact, ContactManifold, ContactManifoldsWorkspace, NonlinearRigidMotion,
    PersistentQueryDispatcher, QueryDispatcher, ShapeCastHit, ShapeCastOptions, ShapeDistance,
    ShapeIntersection, Unsupported,
};
use parry3d::shape::{Shape, ShapeType};
use rapier3d::pipeline::CollisionPipeline;
use rapier3d::prelude::*;

pub fn new_world() -> PhysicsWorld {
    PhysicsWorld {
        gravity: Vector::Y * -9.81,
        integration_parameters: IntegrationParameters::default(),
        physics_pipeline: PhysicsPipeline::new(),
        collision_pipeline: CollisionPipeline::new(),
        islands: IslandManager::new(),
        broad_phase: BroadPhaseBvh::default(),
        narrow_phase: NarrowPhase::with_query_dispatcher(ConvexDispatcher),
        bodies: RigidBodySet::new(),
        colliders: ColliderSet::new(),
        impulse_joints: ImpulseJointSet::new(),
        multibody_joints: MultibodyJointSet::new(),
        soft_bodies: SoftBodySet::new(),
        ccd_solver: CCDSolver::new(),
    }
}

// Keep the two shape families that the break-physics bridge can construct.
// Each operation follows the same branch as Parry's DefaultQueryDispatcher.
struct ConvexDispatcher;

impl QueryDispatcher for ConvexDispatcher {
    fn intersection_test(
        &self,
        pos12: &Pose,
        shape1: &dyn Shape,
        shape2: &dyn Shape,
    ) -> Result<ShapeIntersection, Unsupported> {
        if let (Some(cuboid1), Some(cuboid2)) = (shape1.as_cuboid(), shape2.as_cuboid()) {
            return Ok(intersection_test_cuboid_cuboid(pos12, cuboid1, cuboid2).into());
        }
        let map1 = shape1.as_support_map().ok_or(Unsupported)?;
        let map2 = shape2.as_support_map().ok_or(Unsupported)?;
        Ok(intersection_test_support_map_support_map(pos12, map1, map2).into())
    }

    fn distance(
        &self,
        pos12: &Pose,
        shape1: &dyn Shape,
        shape2: &dyn Shape,
    ) -> Result<ShapeDistance, Unsupported> {
        if let (Some(cuboid1), Some(cuboid2)) = (shape1.as_cuboid(), shape2.as_cuboid()) {
            return Ok(distance_cuboid_cuboid(pos12, cuboid1, cuboid2).into());
        }
        let map1 = shape1.as_support_map().ok_or(Unsupported)?;
        let map2 = shape2.as_support_map().ok_or(Unsupported)?;
        Ok(distance_support_map_support_map(pos12, map1, map2).into())
    }

    fn contact(
        &self,
        pos12: &Pose,
        shape1: &dyn Shape,
        shape2: &dyn Shape,
        prediction: Real,
    ) -> Result<Option<Contact>, Unsupported> {
        let map1 = shape1.as_support_map().ok_or(Unsupported)?;
        let map2 = shape2.as_support_map().ok_or(Unsupported)?;
        Ok(contact_support_map_support_map(
            pos12, map1, map2, prediction,
        ))
    }

    fn closest_points(
        &self,
        pos12: &Pose,
        shape1: &dyn Shape,
        shape2: &dyn Shape,
        max_dist: Real,
    ) -> Result<ClosestPoints, Unsupported> {
        let map1 = shape1.as_support_map().ok_or(Unsupported)?;
        let map2 = shape2.as_support_map().ok_or(Unsupported)?;
        Ok(closest_points_support_map_support_map(
            pos12, map1, map2, max_dist,
        ))
    }

    fn cast_shapes(
        &self,
        pos12: &Pose,
        local_vel12: Vector,
        shape1: &dyn Shape,
        shape2: &dyn Shape,
        options: ShapeCastOptions,
    ) -> Result<Option<ShapeCastHit>, Unsupported> {
        let map1 = shape1.as_support_map().ok_or(Unsupported)?;
        let map2 = shape2.as_support_map().ok_or(Unsupported)?;
        Ok(cast_shapes_support_map_support_map(
            pos12,
            local_vel12,
            map1,
            map2,
            options,
        ))
    }

    fn cast_shapes_nonlinear(
        &self,
        motion1: &NonlinearRigidMotion,
        shape1: &dyn Shape,
        motion2: &NonlinearRigidMotion,
        shape2: &dyn Shape,
        start_time: Real,
        end_time: Real,
        stop_at_penetration: bool,
    ) -> Result<Option<ShapeCastHit>, Unsupported> {
        let map1 = shape1.as_support_map().ok_or(Unsupported)?;
        let map2 = shape2.as_support_map().ok_or(Unsupported)?;
        let mode = if stop_at_penetration {
            NonlinearShapeCastMode::StopAtPenetration
        } else {
            NonlinearShapeCastMode::directional_toi(shape1, shape2)
        };
        Ok(cast_shapes_nonlinear_support_map_support_map(
            self, motion1, map1, shape1, motion2, map2, shape2, start_time, end_time, mode,
        ))
    }
}

impl<ManifoldData, ContactData> PersistentQueryDispatcher<ManifoldData, ContactData>
    for ConvexDispatcher
where
    ManifoldData: Default + Clone + Send + Sync,
    ContactData: Default + Copy + Send + Sync,
{
    fn contact_manifolds(
        &self,
        pos12: &Pose,
        shape1: &dyn Shape,
        shape2: &dyn Shape,
        prediction: Real,
        manifolds: &mut Vec<ContactManifold<ManifoldData, ContactData>>,
        _workspace: &mut Option<ContactManifoldsWorkspace>,
    ) -> Result<(), Unsupported> {
        if manifolds.is_empty() {
            manifolds.push(ContactManifold::new());
        }
        self.contact_manifold_convex_convex(
            pos12,
            shape1,
            shape2,
            None,
            None,
            prediction,
            &mut manifolds[0],
        )
    }

    fn contact_manifold_convex_convex(
        &self,
        pos12: &Pose,
        shape1: &dyn Shape,
        shape2: &dyn Shape,
        normal_constraints1: Option<&dyn NormalConstraints>,
        normal_constraints2: Option<&dyn NormalConstraints>,
        prediction: Real,
        manifold: &mut ContactManifold<ManifoldData, ContactData>,
    ) -> Result<(), Unsupported> {
        match (shape1.shape_type(), shape2.shape_type()) {
            (ShapeType::Cuboid, ShapeType::Cuboid) => {
                contact_manifold_cuboid_cuboid_shapes(pos12, shape1, shape2, prediction, manifold);
            }
            _ => {
                let (map1, border1) = shape1.as_polygonal_feature_map().ok_or(Unsupported)?;
                let (map2, border2) = shape2.as_polygonal_feature_map().ok_or(Unsupported)?;
                contact_manifold_pfm_pfm(
                    pos12,
                    map1,
                    border1,
                    normal_constraints1,
                    map2,
                    border2,
                    normal_constraints2,
                    prediction,
                    manifold,
                );
            }
        }
        Ok(())
    }
}
