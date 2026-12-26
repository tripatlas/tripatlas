/**
 * 计划级能力矩阵的唯一真源在 `@tripatlas/core/permissions`，
 * 服务端在此转出，业务代码不需要感知共享包的子路径。
 */
export {
  ALL_CAPABILITIES,
  CAPABILITY_LABELS,
  CAPABILITY_MATRIX,
  ROLE_RANK,
  capabilitiesOf,
  hasCapability,
  isRoleHigherThan,
  type Capability,
  type PlanRole,
} from '@tripatlas/core/permissions';
