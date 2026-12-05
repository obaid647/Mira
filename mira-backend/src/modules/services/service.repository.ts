import type { PrismaClient } from '../../generated/prisma/client.js';
import type { BookingPolicy, Service } from '../../types/domain.js';
import { profileService, type ProfileDetails } from '../configuration/configuration.policy.js';

function projected(row: Awaited<ReturnType<PrismaClient['service']['findUnique']>>): Service | null {
  return row && { ...row, bookingPolicy: (row.bookingPolicy as BookingPolicy | null) ?? undefined };
}

export class ServiceRepository {
  constructor(private db: PrismaClient) {}
  async list(businessId: string, versionId?: string) {
    if (versionId) {
      const profiles = await this.db.serviceProfile.findMany({ where: { businessId, versionId }, orderBy: { serviceId: 'asc' } });
      return profiles.map(profile => profileService(businessId, profile.serviceId, profile.details as unknown as ProfileDetails, profile.sourceRow));
    }
    const services = await this.db.service.findMany({ where: { businessId }, orderBy: { id: 'asc' } });
    return services.map(row => projected(row)!);
  }
  async byId(businessId: string, id: string, versionId?: string) {
    if (versionId) {
      const profile = await this.db.serviceProfile.findUnique({ where: { versionId_businessId_serviceId: { versionId, businessId, serviceId: id } } });
      return profile ? profileService(businessId, id, profile.details as unknown as ProfileDetails, profile.sourceRow) : null;
    }
    return projected(await this.db.service.findUnique({ where: { id_businessId: { id, businessId } } }));
  }
}
