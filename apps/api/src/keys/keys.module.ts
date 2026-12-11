import { Module } from '@nestjs/common';
import { CollaborationModule } from '../collaboration/collaboration.module.js';
import { WorkspaceEncryptionController } from './workspace-encryption.controller.js';
import { WorkspaceEncryptionService } from './workspace-encryption.service.js';
import { WorkspaceKeyChangeService } from './workspace-key-change.service.js';
import { WorkspaceRootsService } from './workspace-roots.service.js';

/**
 * The key that protects a workspace: which provider holds its root, and the
 * code that carries out an approved change of it. Approval itself belongs to
 * the change requests of the collaboration module.
 */
@Module({
  imports: [CollaborationModule],
  controllers: [WorkspaceEncryptionController],
  providers: [WorkspaceRootsService, WorkspaceKeyChangeService, WorkspaceEncryptionService],
  exports: [WorkspaceRootsService, WorkspaceKeyChangeService],
})
export class KeysModule {}
