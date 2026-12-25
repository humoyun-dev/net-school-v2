import { Module } from '@nestjs/common';
import { Access } from '../../common/access.ts';
import {
  DevicePolicyController,
  HelperAppsController,
  HelperPolicyController,
  PolicyStatusController,
} from './device-policy.controller.ts';
import { PolicyController } from './policy.controller.ts';
import { PolicyService } from './policy.service.ts';
import { PolicyDeliveryService } from './policy-delivery.service.ts';
import { SuspensionController } from './suspension.controller.ts';
import { SuspensionService } from './suspension.service.ts';
import { DeviceWallpaperController, WallpaperController } from './wallpaper.controller.ts';
import { WallpaperService } from './wallpaper.service.ts';

@Module({
  controllers: [
    PolicyController,
    SuspensionController,
    DevicePolicyController,
    HelperPolicyController,
    HelperAppsController,
    PolicyStatusController,
    WallpaperController,
    DeviceWallpaperController,
  ],
  providers: [Access, PolicyService, PolicyDeliveryService, SuspensionService, WallpaperService],
  exports: [PolicyService, PolicyDeliveryService, SuspensionService],
})
export class PolicyModule {}
