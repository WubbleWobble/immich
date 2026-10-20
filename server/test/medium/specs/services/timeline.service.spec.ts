import { BadRequestException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AlbumKind, AssetStatus, AssetType, AssetVisibility, SharedLinkType } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LockRepository } from 'src/repositories/lock.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { DB } from 'src/schema/index.js';
import { TimelineService } from 'src/services/timeline.service.js';
import { upsertTags } from 'src/utils/tag.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = (db?: Kysely<DB>) => {
  return newMediumService(TimelineService, {
    database: db || defaultDatabase,
    real: [AlbumRepository, AssetRepository, AccessRepository, LockRepository, PartnerRepository],
    mock: [LoggingRepository],
  });
};

const newPersonTimeline = async (ctx: ReturnType<typeof setup>['ctx']) => {
  const { user: viewer } = await ctx.newUser();
  const { user: other } = await ctx.newUser({ clusterGroupId: viewer.clusterGroupId });
  const { person } = await ctx.newPerson({ ownerId: viewer.id });
  const personId = person.personGroupId;
  const newFaceAsset = async (ownerId: string, localDateTime: string) => {
    const { asset } = await ctx.newAsset({ ownerId, localDateTime });
    await ctx.newExif({ assetId: asset.id, make: 'Canon' });
    await ctx.newAssetFace({ assetId: asset.id, personGroupId: personId });
    return asset;
  };
  return { viewer, other, personId, newFaceAsset };
};

/**
 * R79: an owner's trashed photo hidden only by a locked smart album on its tag, an ordinary trashed photo, and a live
 * tagged photo.
 */
const newSmartLockedTrash = async (ctx: ReturnType<typeof setup>['ctx']) => {
  const { user } = await ctx.newUser();
  const localDateTime = new Date('1970-02-12');
  const trashed = { status: AssetStatus.Trashed, deletedAt: new Date(), localDateTime };
  const { asset: hidden } = await ctx.newAsset({ ownerId: user.id, ...trashed });
  const { asset: visible } = await ctx.newAsset({ ownerId: user.id, ...trashed });
  const { asset: live } = await ctx.newAsset({ ownerId: user.id, localDateTime });
  for (const asset of [hidden, visible, live]) {
    await ctx.newExif({ assetId: asset.id, make: 'Canon' });
  }
  const [tag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['private'] });
  await ctx.newTagAsset({ tagIds: [tag.id], assetIds: [hidden.id, live.id] });
  const filter = { tagIds: [tag.id] } as any;
  const { album: lockedSmart } = await ctx.newAlbum({ ownerId: user.id, kind: AlbumKind.Smart, filter });
  await ctx.get(LockRepository).lockAlbum(user.id, lockedSmart.id);
  return { user, hidden, visible, live, filter, lockedSmart };
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe(TimelineService.name, () => {
  describe('getTimeBuckets', () => {
    it('should get time buckets by month', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const dates = [new Date('1970-01-01'), new Date('1970-02-10'), new Date('1970-02-11'), new Date('1970-02-11')];
      for (const localDateTime of dates) {
        const { asset } = await ctx.newAsset({ ownerId: user.id, localDateTime });
        await ctx.newExif({ assetId: asset.id, make: 'Canon' });
      }

      const response = sut.getTimeBuckets(auth, {});
      await expect(response).resolves.toEqual([
        { count: 3, timeBucket: '1970-02-01' },
        { count: 1, timeBucket: '1970-01-01' },
      ]);
    });

    it('should return error if time bucket is requested with partners asset and archived', async () => {
      const { sut } = setup();
      const auth = factory.auth();
      const response1 = sut.getTimeBuckets(auth, { withPartners: true, visibility: AssetVisibility.Archive });
      await expect(response1).rejects.toBeInstanceOf(BadRequestException);
      await expect(response1).rejects.toThrow(
        'Only non-archived, non-trashed, non-favorited, non-locked assets can be requested for other users',
      );

      const response2 = sut.getTimeBuckets(auth, { withPartners: true, visibility: AssetVisibility.Hidden });
      await expect(response2).rejects.toBeInstanceOf(BadRequestException);
      await expect(response2).rejects.toThrow(
        'Only non-archived, non-trashed, non-favorited, non-locked assets can be requested for other users',
      );
    });

    it('should default to timeline visibility if time bucket is requested with partners assets', async () => {
      const { sut } = setup();
      const auth = factory.auth();
      await expect(sut.getTimeBuckets(auth, { withPartners: true })).resolves.toEqual([]);
    });

    it('should return error if time bucket is requested with partners asset and favorite', async () => {
      const { sut } = setup();
      const auth = factory.auth();
      const response1 = sut.getTimeBuckets(auth, { withPartners: true, isFavorite: false });
      await expect(response1).rejects.toBeInstanceOf(BadRequestException);
      await expect(response1).rejects.toThrow(
        'Only non-archived, non-trashed, non-favorited, non-locked assets can be requested for other users',
      );

      const response2 = sut.getTimeBuckets(auth, { withPartners: true, isFavorite: true });
      await expect(response2).rejects.toBeInstanceOf(BadRequestException);
      await expect(response2).rejects.toThrow(
        'Only non-archived, non-trashed, non-favorited, non-locked assets can be requested for other users',
      );
    });

    it('should return error if time bucket is requested with partners asset and trash', async () => {
      const { sut } = setup();
      const auth = factory.auth();
      const response = sut.getTimeBuckets(auth, { withPartners: true, isTrashed: true });
      await expect(response).rejects.toBeInstanceOf(BadRequestException);
      await expect(response).rejects.toThrow(
        'Only non-archived, non-trashed, non-favorited, non-locked assets can be requested for other users',
      );
    });

    it('should return error if time bucket is requested with locked visibility for partner', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: partner.id, sharedWithId: user.id });

      const auth = factory.auth({ user, session: { hasElevatedPermission: true } });

      const response = sut.getTimeBuckets(auth, { userId: partner.id, visibility: AssetVisibility.Locked });
      await expect(response).rejects.toThrow(
        'Only non-archived, non-trashed, non-favorited, non-locked assets can be requested for other users',
      );
    });

    it('should not allow access for unrelated shared links', async () => {
      const { sut } = setup();
      const auth = factory.auth({ sharedLink: {} });
      const response = sut.getTimeBuckets(auth, {});
      await expect(response).rejects.toBeInstanceOf(BadRequestException);
      await expect(response).rejects.toThrow('Not found or no timeline.read access');
    });
  });

  describe('getTimeBucket', () => {
    it('should return time bucket', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        localDateTime: new Date('1970-02-12'),
        deletedAt: new Date(),
      });
      await ctx.newExif({ assetId: asset.id, make: 'Canon' });
      const auth = factory.auth({ user: { id: user.id } });
      const rawResponse = await sut.getTimeBucket(auth, { timeBucket: '1970-02-01', isTrashed: true });
      const response = JSON.parse(rawResponse);
      expect(response).toEqual(expect.objectContaining({ isTrashed: [true] }));
    });

    it('should handle a bucket without any assets', async () => {
      const { sut } = setup();
      const rawResponse = await sut.getTimeBucket(factory.auth(), { timeBucket: '1970-02-01' });
      const response = JSON.parse(rawResponse);
      expect(response).toEqual({
        city: [],
        country: [],
        createdAt: [],
        duration: [],
        id: [],
        visibility: [],
        isFavorite: [],
        isImage: [],
        isTrashed: [],
        livePhotoVideoId: [],
        fileCreatedAt: [],
        localOffsetHours: [],
        ownerId: [],
        projectionType: [],
        ratio: [],
        status: [],
        thumbhash: [],
      });
    });

    it('should handle 5 digit years', async () => {
      const { sut } = setup();
      const rawResponse = await sut.getTimeBucket(factory.auth(), { timeBucket: '012345-01-01' });
      const response = JSON.parse(rawResponse);
      expect(response).toEqual(expect.objectContaining({ id: [] }));
    });

    it('should return time bucket in trash', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        localDateTime: new Date('1970-02-12'),
        deletedAt: new Date(),
      });
      await ctx.newExif({ assetId: asset.id, make: 'Canon' });
      const auth = factory.auth({ user: { id: user.id } });
      const rawResponse = await sut.getTimeBucket(auth, { timeBucket: '1970-02-01', isTrashed: true });
      const response = JSON.parse(rawResponse);
      expect(response).toEqual(expect.objectContaining({ isTrashed: [true] }));
    });

    it('should return false for favorite status unless asset owner', async () => {
      const { sut, ctx } = setup();
      const [{ asset: asset1 }, { asset: asset2 }] = await Promise.all([
        ctx.newUser().then(async ({ user }) => {
          const result = await ctx.newAsset({
            ownerId: user.id,
            fileCreatedAt: new Date('1970-02-12'),
            localDateTime: new Date('1970-02-12'),
            isFavorite: true,
          });
          await ctx.newExif({ assetId: result.asset.id, make: 'Canon' });
          return result;
        }),

        ctx.newUser().then(async ({ user }) => {
          const result = await ctx.newAsset({
            ownerId: user.id,
            fileCreatedAt: new Date('1970-02-13'),
            localDateTime: new Date('1970-02-13'),
            isFavorite: true,
          });
          await ctx.newExif({ assetId: result.asset.id, make: 'Canon' });
          return result;
        }),
      ]);

      await Promise.all([
        ctx.newPartner({ sharedById: asset1.ownerId, sharedWithId: asset2.ownerId }),
        ctx.newPartner({ sharedById: asset2.ownerId, sharedWithId: asset1.ownerId }),
      ]);

      const auth1 = factory.auth({ user: { id: asset1.ownerId } });
      const rawResponse1 = await sut.getTimeBucket(auth1, {
        timeBucket: '1970-02-01',
        withPartners: true,
        visibility: AssetVisibility.Timeline,
      });
      const response1 = JSON.parse(rawResponse1);
      expect(response1).toEqual(expect.objectContaining({ id: [asset2.id, asset1.id], isFavorite: [false, true] }));

      const auth2 = factory.auth({ user: { id: asset2.ownerId } });
      const rawResponse2 = await sut.getTimeBucket(auth2, {
        timeBucket: '1970-02-01',
        withPartners: true,
        visibility: AssetVisibility.Timeline,
      });
      const response2 = JSON.parse(rawResponse2);
      expect(response2).toEqual(expect.objectContaining({ id: [asset2.id, asset1.id], isFavorite: [true, false] }));
    });
  });

  it('should strip geodata metadata if shared link without exif', async () => {
    const { sut, ctx } = setup();
    const sharedLinkRepo = ctx.get(SharedLinkRepository);

    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      localDateTime: new Date('1970-02-12'),
      deletedAt: new Date(),
    });
    const { album } = await ctx.newAlbum({ ownerId: user.id });
    await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });

    const { id: sharedLinkId } = await sharedLinkRepo.create({
      allowUpload: false,
      key: Buffer.from('123'),
      type: SharedLinkType.Album,
      userId: user.id,
      albumId: album.id,
    });

    await ctx.newExif({ assetId: asset.id, city: 'Austin', country: 'USA' });
    const auth = factory.auth({ sharedLink: { id: sharedLinkId, showExif: false } });
    const rawResponse = await sut.getTimeBucket(auth, { albumId: album.id, timeBucket: '1970-02-01', isTrashed: true });
    const response = JSON.parse(rawResponse);
    expect(response).not.toEqual(expect.objectContaining({ city: expect.any(Array), country: expect.any(Array) }));
  });
  describe('person timelines and locks', () => {
    it("a still granted through a shared album keeps its motion id although the owner's lock hides it (R56)", async () => {
      const { sut, ctx } = setup();
      const { viewer, other, personId } = await newPersonTimeline(ctx);
      await ctx.newPartner({ sharedById: other.id, sharedWithId: viewer.id });
      const newLivePhoto = async (localDateTime: string) => {
        const { asset: motion } = await ctx.newAsset({
          ownerId: other.id,
          type: AssetType.Video,
          visibility: AssetVisibility.Hidden,
          localDateTime,
        });
        const { asset: still } = await ctx.newAsset({ ownerId: other.id, livePhotoVideoId: motion.id, localDateTime });
        await ctx.newExif({ assetId: still.id, make: 'Canon' });
        await ctx.newAssetFace({ assetId: still.id, personGroupId: personId });
        return { still, motion };
      };
      const granted = await newLivePhoto('1970-02-15T00:00:00.000Z');
      const partnerOnly = await newLivePhoto('1970-02-16T00:00:00.000Z');
      const { album: locked } = await ctx.newAlbum({ ownerId: other.id }, [granted.motion.id, partnerOnly.motion.id]);
      await ctx.get(LockRepository).lockAlbum(other.id, locked.id);
      // the viewer's own album, which the owner is not a member of, grants one still (and its motion part)
      await ctx.newAlbum({ ownerId: viewer.id }, [granted.still.id]);

      const bucket = JSON.parse(
        await sut.getTimeBucket(factory.auth({ user: viewer }), {
          timeBucket: '1970-02-01',
          personId,
          withPartners: true,
          visibility: AssetVisibility.Timeline,
        }),
      );
      const motionOf = (id: string) => bucket.livePhotoVideoId[(bucket.id as string[]).indexOf(id)];
      expect(motionOf(granted.still.id)).toBe(granted.motion.id);
      expect(motionOf(partnerOnly.still.id)).toBeNull();
    });

    it("shared-album assets follow album-grant rules: the owner's lock never hides them, the viewer's own does", async () => {
      const { sut, ctx } = setup();
      const { viewer, other, personId, newFaceAsset } = await newPersonTimeline(ctx);
      await newFaceAsset(viewer.id, '1970-01-15T00:00:00.000Z');
      const lockedByOwner = await newFaceAsset(other.id, '1970-02-15T00:00:00.000Z');
      const lockedByViewer = await newFaceAsset(other.id, '1970-03-15T00:00:00.000Z');
      // an asset outside any share never shows up
      await newFaceAsset(other.id, '1970-04-15T00:00:00.000Z');
      const { album: ownerLockedAlbum } = await ctx.newAlbum({ ownerId: other.id }, [lockedByOwner.id]);
      const { album: viewerLockedAlbum } = await ctx.newAlbum({ ownerId: other.id }, [lockedByViewer.id]);
      await ctx.newAlbumUser({ albumId: ownerLockedAlbum.id, userId: viewer.id });
      await ctx.newAlbumUser({ albumId: viewerLockedAlbum.id, userId: viewer.id });

      const plain = factory.auth({ user: viewer });
      const elevated = factory.auth({ user: viewer, session: { hasElevatedPermission: true } });
      const revealing = {
        ...elevated,
        revealedLocks: { albumIds: [ownerLockedAlbum.id, viewerLockedAlbum.id], containerIds: [] },
      };
      const buckets = async (auth: typeof plain) => {
        const items = await sut.getTimeBuckets(auth, { personId });
        return items.map(({ timeBucket }) => timeBucket).toSorted();
      };

      await expect(buckets(plain)).resolves.toEqual(['1970-01-01', '1970-02-01', '1970-03-01']);

      await ctx.get(LockRepository).lockAlbum(other.id, ownerLockedAlbum.id);
      await ctx.get(LockRepository).lockAlbum(viewer.id, viewerLockedAlbum.id);

      // the album owner's lock does not affect the viewer's grant (spec §4, ruling R19); the viewer's own lock does
      await expect(buckets(plain)).resolves.toEqual(['1970-01-01', '1970-02-01']);
      await expect(buckets(elevated)).resolves.toEqual(['1970-01-01', '1970-02-01']);
      await expect(buckets(revealing)).resolves.toEqual(['1970-01-01', '1970-02-01', '1970-03-01']);

      const bucket = async (auth: typeof plain, timeBucket: string) =>
        JSON.parse(await sut.getTimeBucket(auth, { personId, timeBucket })).id as string[];
      await expect(bucket(plain, '1970-02-01')).resolves.toEqual([lockedByOwner.id]);
      await expect(bucket(plain, '1970-03-01')).resolves.toEqual([]);
      await expect(bucket(revealing, '1970-03-01')).resolves.toEqual([lockedByViewer.id]);
    });

    it("a partner's lock hides the partner's assets, but not ones the partner shared with the viewer in an album", async () => {
      const { sut, ctx } = setup();
      const { viewer, other: partner, personId, newFaceAsset } = await newPersonTimeline(ctx);
      await ctx.newPartner({ sharedById: partner.id, sharedWithId: viewer.id });
      await newFaceAsset(viewer.id, '1970-01-15T00:00:00.000Z');
      const inSharedAlbum = await newFaceAsset(partner.id, '1970-02-15T00:00:00.000Z');
      const partnerOnly = await newFaceAsset(partner.id, '1970-05-15T00:00:00.000Z');
      const { album: sharedAlbum } = await ctx.newAlbum({ ownerId: partner.id }, [inSharedAlbum.id]);
      const { album: privateAlbum } = await ctx.newAlbum({ ownerId: partner.id }, [partnerOnly.id]);
      await ctx.newAlbumUser({ albumId: sharedAlbum.id, userId: viewer.id });

      const auth = factory.auth({ user: viewer });
      const dto = { personId, withPartners: true, visibility: AssetVisibility.Timeline };
      const buckets = async () => {
        const items = await sut.getTimeBuckets(auth, dto);
        return items.map(({ timeBucket }) => timeBucket).toSorted();
      };

      await expect(buckets()).resolves.toEqual(['1970-01-01', '1970-02-01', '1970-05-01']);

      await ctx.get(LockRepository).lockAlbum(partner.id, sharedAlbum.id);
      await ctx.get(LockRepository).lockAlbum(partner.id, privateAlbum.id);
      await expect(buckets()).resolves.toEqual(['1970-01-01', '1970-02-01']);
      await expect(
        sut.getTimeBucket(auth, { ...dto, timeBucket: '1970-05-01' }).then((json) => JSON.parse(json).id),
      ).resolves.toEqual([]);
    });
  });

  describe('stack counts and locks', () => {
    it('a time bucket stack count excludes members hidden for their owner (R36-1)', async () => {
      const { sut, ctx } = setup();
      const { user: viewer } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: partner.id, sharedWithId: viewer.id });

      const newLockedStack = async (ownerId: string) => {
        const members = [];
        for (const day of ['10', '11', '12']) {
          const { asset } = await ctx.newAsset({ ownerId, localDateTime: `1970-02-${day}T00:00:00.000Z` });
          await ctx.newExif({ assetId: asset.id, make: 'Canon' });
          members.push(asset);
        }
        const [primary, hidden, visible] = members;
        const { stack } = await ctx.newStack({ ownerId }, [primary.id, hidden.id, visible.id]);
        const { album } = await ctx.newAlbum({ ownerId }, [hidden.id]);
        await ctx.get(LockRepository).lockAlbum(ownerId, album.id);
        return { stack, primary };
      };
      const own = await newLockedStack(viewer.id);
      const partners = await newLockedStack(partner.id);

      const stackOf = async (auth: AuthDto, userId: string) => {
        const json = await sut.getTimeBucket(auth, {
          timeBucket: '1970-02-01',
          userId,
          withStacked: true,
          visibility: AssetVisibility.Timeline,
        });
        const { id, stack } = JSON.parse(json) as { id: string[]; stack: Array<[string, string] | null> };
        return { id, stack };
      };

      const plain = factory.auth({ user: viewer });
      const elevated = factory.auth({ user: viewer, session: { hasElevatedPermission: true } });

      // the owner, plain and elevated without reveal: 2 visible members, not 3
      for (const auth of [plain, elevated]) {
        await expect(stackOf(auth, viewer.id)).resolves.toEqual({ id: [own.primary.id], stack: [[own.stack.id, '2']] });
      }
      // revealing the lock (elevated) counts the member again
      const lockedAlbumId = await ctx.database
        .selectFrom('locked_album')
        .select('albumId')
        .where('userId', '=', viewer.id)
        .executeTakeFirstOrThrow();
      await expect(
        stackOf({ ...elevated, revealedLocks: { albumIds: [lockedAlbumId.albumId], containerIds: [] } }, viewer.id),
      ).resolves.toEqual({ id: [own.primary.id], stack: [[own.stack.id, '3']] });

      // a partner's hidden member is never counted, elevated or not
      for (const auth of [plain, elevated]) {
        await expect(stackOf(auth, partner.id)).resolves.toEqual({
          id: [partners.primary.id],
          stack: [[partners.stack.id, '2']],
        });
      }
    });
  });

  describe('map viewport and locks', () => {
    it('map-viewport bbox timeline buckets exclude hidden assets', async () => {
      const { sut, ctx } = setup();
      const { user: viewer } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      await ctx.newPartner({ sharedById: partner.id, sharedWithId: viewer.id });

      // everything sits inside the viewport except `outside`
      const newGeoAsset = async (ownerId: string, localDateTime: string, latitude = 49.43, longitude = 11.09) => {
        const { asset } = await ctx.newAsset({ ownerId, localDateTime });
        await ctx.newExif({ assetId: asset.id, latitude, longitude });
        return asset;
      };
      const viewerVisible = await newGeoAsset(viewer.id, '1970-01-15T00:00:00.000Z');
      const viewerHidden = await newGeoAsset(viewer.id, '1970-02-15T00:00:00.000Z');
      const partnerVisible = await newGeoAsset(partner.id, '1970-03-15T00:00:00.000Z');
      const partnerHidden = await newGeoAsset(partner.id, '1970-04-15T00:00:00.000Z');
      await newGeoAsset(viewer.id, '1970-05-15T00:00:00.000Z', 10, 10);
      const { album: viewerLocked } = await ctx.newAlbum({ ownerId: viewer.id }, [viewerHidden.id]);
      const { album: partnerLocked } = await ctx.newAlbum({ ownerId: partner.id }, [partnerHidden.id]);
      await ctx.get(LockRepository).lockAlbum(viewer.id, viewerLocked.id);
      await ctx.get(LockRepository).lockAlbum(partner.id, partnerLocked.id);

      const bbox = { west: 11.07, south: 49.41, east: 11.11, north: 49.45 };
      const dto = { bbox, withPartners: true, visibility: AssetVisibility.Timeline };
      const buckets = async (auth: AuthDto) => {
        const items = await sut.getTimeBuckets(auth, dto);
        return items.map(({ timeBucket }) => timeBucket).toSorted();
      };
      const bucketIds = async (auth: AuthDto, timeBucket: string) =>
        JSON.parse(await sut.getTimeBucket(auth, { ...dto, timeBucket })).id as string[];

      const plain = factory.auth({ user: viewer });
      const elevated = factory.auth({ user: viewer, session: { hasElevatedPermission: true } });
      const revealing = {
        ...elevated,
        revealedLocks: { albumIds: [viewerLocked.id, partnerLocked.id], containerIds: [] },
      };

      await expect(buckets(plain)).resolves.toEqual(['1970-01-01', '1970-03-01']);
      await expect(bucketIds(plain, '1970-01-01')).resolves.toEqual([viewerVisible.id]);
      await expect(bucketIds(plain, '1970-03-01')).resolves.toEqual([partnerVisible.id]);
      await expect(bucketIds(plain, '1970-02-01')).resolves.toEqual([]);
      await expect(bucketIds(plain, '1970-04-01')).resolves.toEqual([]);

      // the map is list-like (spec §15.3): elevation alone reveals nothing
      await expect(buckets(elevated)).resolves.toEqual(['1970-01-01', '1970-03-01']);
      await expect(bucketIds(elevated, '1970-02-01')).resolves.toEqual([]);

      // the viewer's reveal covers the viewer's own lock only, never the partner's; without elevation it is ignored
      await expect(buckets(revealing)).resolves.toEqual(['1970-01-01', '1970-02-01', '1970-03-01']);
      await expect(bucketIds(revealing, '1970-02-01')).resolves.toEqual([viewerHidden.id]);
      await expect(bucketIds(revealing, '1970-04-01')).resolves.toEqual([]);
      await expect(buckets({ ...plain, revealedLocks: revealing.revealedLocks })).resolves.toEqual([
        '1970-01-01',
        '1970-03-01',
      ]);
    });
  });
  /**
   * Fork (ruling R79): privacy judgment does not depend on trash state. The owner's Trash view (isTrashed) of an
   * ordinary session - and of an elevated one without reveal - no longer lists a trashed photo hidden only by a locked
   * smart album; elevated + reveal does. A smart album's own view stays live-only.
   */
  describe('trash view and locked smart albums (R79)', () => {
    it("an ordinary session's Trash view omits it; elevated + reveal lists it", async () => {
      const { sut, ctx } = setup();
      const { user, hidden, visible, lockedSmart } = await newSmartLockedTrash(ctx);
      const trashIds = async (auth: AuthDto) =>
        (
          JSON.parse(await sut.getTimeBucket(auth, { timeBucket: '1970-02-01', isTrashed: true })).id as string[]
        ).toSorted();

      const ordinary = factory.auth({ user });
      const elevated = factory.auth({ user, session: { hasElevatedPermission: true } });
      const revealed = { ...elevated, revealedLocks: { albumIds: [lockedSmart.id], containerIds: [] } };

      await expect(trashIds(ordinary)).resolves.toEqual([visible.id]);
      await expect(sut.getTimeBuckets(ordinary, { isTrashed: true })).resolves.toEqual([
        { count: 1, timeBucket: '1970-02-01' },
      ]);
      await expect(trashIds(elevated)).resolves.toEqual([visible.id]);
      await expect(trashIds(revealed)).resolves.toEqual([hidden.id, visible.id].toSorted());
    });

    it("a smart album's own view still excludes a trashed match", async () => {
      const { sut, ctx } = setup();
      const { user, live, filter } = await newSmartLockedTrash(ctx);
      const { album: shown } = await ctx.newAlbum({ ownerId: user.id, kind: AlbumKind.Smart, filter });
      const auth = factory.auth({ user });

      await expect(sut.getTimeBuckets(auth, { albumId: shown.id })).resolves.toEqual([
        { count: 1, timeBucket: '1970-02-01' },
      ]);
      const bucket = JSON.parse(await sut.getTimeBucket(auth, { albumId: shown.id, timeBucket: '1970-02-01' }));
      expect(bucket.id).toEqual([live.id]);
    });
  });
});
