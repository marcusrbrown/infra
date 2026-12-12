/**
 * The S3 key contract lives in `@marcusrbrown/infra-shared/agent/key-layout` so the provisioner and
 * the CLI build the same storage policy from one definition. This module keeps the original import
 * path for the provisioner and its tests.
 */
export * from '@marcusrbrown/infra-shared/agent/key-layout'
