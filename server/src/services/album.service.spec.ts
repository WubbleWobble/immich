import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { SmartAlbumFilter } from 'src/dtos/smart-album-filter.dto.js';
import { AlbumKind, AlbumUserRole, AssetOrder, AssetVisibility, UserMetadataKey } from 'src/enum.js';
import { AlbumService } from 'src/services/album.service.js';
import { AlbumUserFactory } from 'test/factories/album-user.factory.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { getForAlbum } from 'test/mappers.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService, structureLockedTxMock } from 'test/utils.js';

describe(AlbumService.name, () => {
  let sut: AlbumService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AlbumService));
  });

  /** A recompute reads (filter, owner, revision) from the album row itself, in one statement. */
  const mockCacheSource = (album: {
    filter: SmartAlbumFilter | null;
    cacheRevision: number;
    albumUsers: { role: AlbumUserRole; user: { id: string } }[];
  }) => {
    const ownerId = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)?.user.id ?? null;
    mocks.album.getSmartAlbumCacheSource.mockResolvedValue({
      filter: album.filter,
      cacheRevision: album.cacheRevision,
      ownerId,
    });
    mocks.album.updateCachedMetadata.mockResolvedValue(true);
  };

  it('should work', () => {
    expect(sut).toBeDefined();
  });

  describe('getStatistics', () => {
    it('should get the album count', async () => {
      mocks.album.getAll.mockResolvedValue([]);
      await expect(sut.getStatistics(authStub.admin)).resolves.toEqual({
        owned: 0,
        shared: 0,
        notShared: 0,
      });

      expect(mocks.album.getAll).toHaveBeenCalledWith(authStub.admin.user.id, { isOwned: true });
      expect(mocks.album.getAll).toHaveBeenCalledWith(authStub.admin.user.id, { isShared: true });
      expect(mocks.album.getAll).toHaveBeenCalledWith(authStub.admin.user.id, { isOwned: true, isShared: false });
    });

    it('excludes albums hidden by the viewer locks from the counts', async () => {
      const visible = AlbumFactory.create();
      const hidden = AlbumFactory.create();
      mocks.album.getAll.mockResolvedValue([getForAlbum(visible), getForAlbum(hidden)]);
      mocks.lock.hasAnyLocks.mockResolvedValue(true);
      mocks.lock.getHiddenAlbumIds.mockResolvedValue([hidden.id]);

      await expect(sut.getStatistics(authStub.admin)).resolves.toEqual({
        owned: 1,
        shared: 1,
        notShared: 1,
      });
    });
  });

  describe('getAll', () => {
    it('gets list of albums for auth user', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const sharedWithUserAlbum = AlbumFactory.from().owner(owner).albumUser().build();
      mocks.album.getAll.mockResolvedValue([getForAlbum(album), getForAlbum(sharedWithUserAlbum)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 0,
          startDate: null,
          endDate: null,
          lastModifiedAssetTimestamp: null,
        },
        {
          albumId: sharedWithUserAlbum.id,
          assetCount: 0,
          startDate: null,
          endDate: null,
          lastModifiedAssetTimestamp: null,
        },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), {});
      expect(result).toHaveLength(2);
      expect(result[0].id).toEqual(album.id);
      expect(result[1].id).toEqual(sharedWithUserAlbum.id);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, { isOwned: undefined, isShared: undefined });
    });

    it('overlays smart album metadata from search results in the list view', async () => {
      const smartAlbum = AlbumFactory.from().albumUser().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      const { user: owner } = smartAlbum.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const firstAssetId = newUuid();
      mocks.album.getAll.mockResolvedValue([getForAlbum(smartAlbum)]);
      mockCacheSource(smartAlbum);
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: smartAlbum.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);
      mocks.search.searchStatistics.mockResolvedValue({ total: 2 });
      mocks.search.searchDateRange.mockResolvedValue({
        startDate: new Date('2024-10-01T00:00:00Z'),
        endDate: new Date('2024-12-25T00:00:00Z'),
      });
      mocks.search.searchMetadata.mockResolvedValue({
        items: [
          {
            id: firstAssetId,
            fileCreatedAt: new Date('2024-12-25T00:00:00Z'),
            localDateTime: new Date('2024-12-25T00:00:00Z'),
          },
        ] as any,
        hasNextPage: false,
      });

      const result = await sut.getAll(AuthFactory.create(owner), {});

      expect(result).toHaveLength(1);
      expect(result[0].assetCount).toBe(2);
      expect(result[0].albumThumbnailAssetId).toBe(firstAssetId);
      expect(result[0].startDate).toBeDefined();
      expect(result[0].endDate).toBeDefined();
      expect(mocks.search.searchStatistics).toHaveBeenCalledWith(
        expect.objectContaining({ isFavorite: true, userIds: [owner.id] }),
      );
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 1 },
        expect.objectContaining({ isFavorite: true, userIds: [owner.id] }),
      );
      // The freshly computed values are persisted to the album row.
      expect(mocks.album.updateCachedMetadata).toHaveBeenCalledWith(
        smartAlbum.id,
        smartAlbum.cacheRevision,
        expect.objectContaining({ cachedAssetCount: 2, cachedThumbnailAssetId: firstAssetId }),
      );
    });

    it('presents an unevaluable smart album as empty even when the cache looks fresh', async () => {
      // The cached broad results may predate the filter becoming unevaluable; freshness
      // must not resurrect them.
      const smartAlbum = AlbumFactory.from()
        .albumUser()
        .kind(AlbumKind.Smart)
        .filter({ visibility: AssetVisibility.Locked as never })
        .build();
      smartAlbum.cachedAssetCount = 42;
      smartAlbum.cachedThumbnailAssetId = newUuid();
      smartAlbum.cacheRevision = 1;
      smartAlbum.cachedRevision = 1;
      const { user: owner } = smartAlbum.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(smartAlbum)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: smartAlbum.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), {});

      expect(result[0].assetCount).toBe(0);
      expect(result[0].albumThumbnailAssetId).toBeNull();
      expect(mocks.search.searchStatistics).not.toHaveBeenCalled();
    });

    it('presents an ownerless smart album as empty instead of serving the cache', async () => {
      // Corrupt-data edge: no owner row means no library to evaluate against, so cached
      // values (fresh-looking or stale) must not be served.
      const smartAlbum = AlbumFactory.from().albumUser().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      smartAlbum.albumUsers = smartAlbum.albumUsers.filter(({ role }) => role !== AlbumUserRole.Owner);
      smartAlbum.cachedAssetCount = 42;
      smartAlbum.cachedThumbnailAssetId = newUuid();
      const viewer = smartAlbum.albumUsers[0].user;
      mocks.album.getAll.mockResolvedValue([getForAlbum(smartAlbum)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: smartAlbum.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);

      const result = await sut.getAll(AuthFactory.create(viewer), {});

      expect(result[0].assetCount).toBe(0);
      expect(result[0].albumThumbnailAssetId).toBeNull();
      expect(mocks.search.searchStatistics).not.toHaveBeenCalled();
    });

    it('serves smart album metadata from the cache when fresh', async () => {
      const cachedThumbnailAssetId = newUuid();
      const smartAlbum = AlbumFactory.from().albumUser().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      smartAlbum.cachedAssetCount = 7;
      smartAlbum.cachedThumbnailAssetId = cachedThumbnailAssetId;
      smartAlbum.cachedStartDate = '2024-01-15';
      smartAlbum.cachedEndDate = '2024-12-25';
      // published under the current revision -> fresh
      smartAlbum.cacheRevision = 3;
      smartAlbum.cachedRevision = 3;
      const { user: owner } = smartAlbum.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(smartAlbum)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: smartAlbum.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), {});

      expect(result).toHaveLength(1);
      expect(result[0].assetCount).toBe(7);
      expect(result[0].albumThumbnailAssetId).toBe(cachedThumbnailAssetId);
      // Fresh cache means no search query and no rewrite.
      expect(mocks.search.searchMetadata).not.toHaveBeenCalled();
      expect(mocks.album.updateCachedMetadata).not.toHaveBeenCalled();
    });

    it('recomputes smart album metadata when cache is stale', async () => {
      const smartAlbum = AlbumFactory.from().albumUser().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      // Invalidated since the cache was published -> stale.
      smartAlbum.cachedAssetCount = 1;
      smartAlbum.cachedThumbnailAssetId = newUuid();
      smartAlbum.cacheRevision = 4;
      smartAlbum.cachedRevision = 3;
      const { user: owner } = smartAlbum.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const freshAssetId = newUuid();
      mocks.album.getAll.mockResolvedValue([getForAlbum(smartAlbum)]);
      mockCacheSource(smartAlbum);
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: smartAlbum.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);
      mocks.search.searchStatistics.mockResolvedValue({ total: 1 });
      mocks.search.searchDateRange.mockResolvedValue({
        startDate: new Date('2024-12-25T00:00:00Z'),
        endDate: new Date('2024-12-25T00:00:00Z'),
      });
      mocks.search.searchMetadata.mockResolvedValue({
        items: [
          {
            id: freshAssetId,
            fileCreatedAt: new Date('2024-12-25T00:00:00Z'),
            localDateTime: new Date('2024-12-25T00:00:00Z'),
          },
        ] as any,
        hasNextPage: false,
      });

      const result = await sut.getAll(AuthFactory.create(owner), {});

      expect(result[0].assetCount).toBe(1);
      expect(result[0].albumThumbnailAssetId).toBe(freshAssetId);
      expect(mocks.search.searchMetadata).toHaveBeenCalledTimes(1);
      expect(mocks.album.updateCachedMetadata).toHaveBeenCalledWith(
        smartAlbum.id,
        smartAlbum.cacheRevision,
        expect.objectContaining({ cachedAssetCount: 1, cachedThumbnailAssetId: freshAssetId }),
      );
    });

    it('recomputes smart album metadata on first read (nothing published yet)', async () => {
      const smartAlbum = AlbumFactory.from().albumUser().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      // cachedRevision remains null on a never-read album.
      expect(smartAlbum.cachedRevision).toBeNull();
      const { user: owner } = smartAlbum.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const assetId = newUuid();
      mocks.album.getAll.mockResolvedValue([getForAlbum(smartAlbum)]);
      mockCacheSource(smartAlbum);
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: smartAlbum.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);
      mocks.search.searchStatistics.mockResolvedValue({ total: 1 });
      mocks.search.searchDateRange.mockResolvedValue({
        startDate: new Date('2024-05-01T00:00:00Z'),
        endDate: new Date('2024-05-01T00:00:00Z'),
      });
      mocks.search.searchMetadata.mockResolvedValue({
        items: [{ id: assetId, fileCreatedAt: new Date('2024-05-01T00:00:00Z'), localDateTime: null }] as any,
        hasNextPage: false,
      });

      await sut.getAll(AuthFactory.create(owner), {});

      expect(mocks.search.searchMetadata).toHaveBeenCalledTimes(1);
      expect(mocks.album.updateCachedMetadata).toHaveBeenCalledTimes(1);
    });

    it('hides locked albums from the list for their locker', async () => {
      const albumA = AlbumFactory.create();
      const { user: owner } = albumA.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const albumB = AlbumFactory.create();
      mocks.album.getAll.mockResolvedValue([getForAlbum(albumA), getForAlbum(albumB)]);
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.lock.hasAnyLocks.mockResolvedValue(true);
      mocks.lock.getHiddenAlbumIds.mockResolvedValue([albumB.id]);

      const result = await sut.getAll(AuthFactory.create(owner), {});

      expect(result.map(({ id }) => id)).toEqual([albumA.id]);
      // Not elevated: the reveal set must not reach the derivation.
      expect(mocks.lock.getHiddenAlbumIds).toHaveBeenCalledWith(owner.id, { albumIds: [], containerIds: [] });
    });

    it('honours the reveal set only in an elevated session', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([]);
      mocks.lock.hasAnyLocks.mockResolvedValue(true);
      mocks.lock.getHiddenAlbumIds.mockResolvedValue([]);

      const auth = AuthFactory.from(owner).session({ hasElevatedPermission: true }).build();
      auth.revealedLocks = { albumIds: [album.id], containerIds: [] };

      await sut.getAll(auth, {});

      expect(mocks.lock.getHiddenAlbumIds).toHaveBeenCalledWith(owner.id, { albumIds: [album.id], containerIds: [] });
    });

    it('gets list of albums that have a specific asset', async () => {
      const album = AlbumFactory.from()
        .owner({ isAdmin: true })
        .albumUser()
        .asset({}, (builder) => builder.exif())
        .asset({}, (builder) => builder.exif())
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getByAssetId.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMatchingSmartAlbumsByAssetId.mockResolvedValue([]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 1,
          startDate: new Date('1970-01-01'),
          endDate: new Date('1970-01-01'),
          lastModifiedAssetTimestamp: new Date('1970-01-01'),
        },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), { assetId: album.assets[0].id });
      expect(result).toHaveLength(1);
      expect(result[0].id).toEqual(album.id);
      expect(mocks.album.getByAssetId).toHaveBeenCalledTimes(1);
    });

    it('gets list of albums that are shared', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 0,
          startDate: null,
          endDate: null,
          lastModifiedAssetTimestamp: null,
        },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), { isShared: true });
      expect(result).toHaveLength(1);
      expect(result[0].id).toEqual(album.id);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining({ isShared: true }));
    });

    it('gets list of albums that are NOT shared', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 0,
          startDate: null,
          endDate: null,
          lastModifiedAssetTimestamp: null,
        },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), { isShared: false });
      expect(result).toHaveLength(1);
      expect(result[0].id).toEqual(album.id);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining({ isShared: false }));
    });

    it('gets only owned albums when isOwned=true', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: album.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), { isOwned: true });
      expect(result).toHaveLength(1);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining({ isOwned: true }));
    });

    it('gets only shared-with-me albums when isOwned=false', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: album.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), { isOwned: false });
      expect(result).toHaveLength(1);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, expect.objectContaining({ isOwned: false }));
    });

    it('gets owned shared-out albums when isOwned=true and isShared=true', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: album.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);

      const result = await sut.getAll(AuthFactory.create(owner), { isOwned: true, isShared: true });
      expect(result).toHaveLength(1);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, { isOwned: true, isShared: true });
    });

    it('returns empty list when isOwned=false and isShared=false', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getAll.mockResolvedValue([]);

      const result = await sut.getAll(AuthFactory.create(owner), { isOwned: false, isShared: false });
      expect(result).toHaveLength(0);
      expect(mocks.album.getAll).toHaveBeenCalledWith(owner.id, { isOwned: false, isShared: false });
    });
  });

  it('counts assets correctly', async () => {
    const album = AlbumFactory.create();
    const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
    mocks.album.getAll.mockResolvedValue([getForAlbum(album)]);
    mocks.album.getMetadataForIds.mockResolvedValue([
      {
        albumId: album.id,
        assetCount: 1,
        startDate: new Date('1970-01-01'),
        endDate: new Date('1970-01-01'),
        lastModifiedAssetTimestamp: new Date('1970-01-01'),
      },
    ]);

    const result = await sut.getAll(AuthFactory.create(owner), {});
    expect(result).toHaveLength(1);
    expect(result[0].assetCount).toEqual(1);
    expect(mocks.album.getAll).toHaveBeenCalledTimes(1);
  });

  describe('create', () => {
    it('should require elevation to create a smart album once the owner holds a lock (R70)', async () => {
      const auth = AuthFactory.from().session({ hasElevatedPermission: false }).build();
      mocks.lock.hasAnyLocks.mockResolvedValue(true);

      await expect(
        sut.create(auth, { albumName: 'Smart Album', kind: AlbumKind.Smart, filter: { isFavorite: true } }),
      ).rejects.toThrow('Elevated permission is required');

      expect(mocks.album.create).not.toHaveBeenCalled();
      // the filter is never evaluated to decide
      expect(mocks.lock.getOwnerLockVisibility).not.toHaveBeenCalled();
      expect(mocks.search.searchStatistics).not.toHaveBeenCalled();
    });

    it('should not consult the locks to create a regular album', async () => {
      const auth = AuthFactory.from().session({ hasElevatedPermission: false }).build();
      mocks.lock.hasAnyLocks.mockResolvedValue(true);
      mocks.album.create.mockResolvedValue(getForAlbum(AlbumFactory.create()));
      mocks.user.getMetadata.mockResolvedValue([]);

      await sut.create(auth, { albumName: 'Regular Album', kind: AlbumKind.Regular });

      expect(mocks.album.create).toHaveBeenCalled();
      expect(mocks.lock.hasAnyLocks).not.toHaveBeenCalled();
    });

    it('should create a smart album with a filter', async () => {
      const owner = UserFactory.create();
      const auth = AuthFactory.create(owner);
      const personId = newUuid();
      const album = AlbumFactory.from()
        .owner(owner)
        .kind(AlbumKind.Smart)
        .filter({ personIds: [personId] })
        .build();

      mocks.album.create.mockResolvedValue(getForAlbum(album));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.user.getMetadata.mockResolvedValue([]);

      const result = await sut.create(auth, {
        albumName: 'Smart Album',
        kind: AlbumKind.Smart,
        filter: { personIds: [personId] },
      });

      expect(result.kind).toEqual(AlbumKind.Smart);
      expect(result.filter).toBeDefined();
      expect(mocks.album.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: AlbumKind.Smart,
          filter: { personIds: [personId] },
        }),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });

    it('should reject a smart album payload that includes assetIds', async () => {
      const owner = UserFactory.create();
      const auth = AuthFactory.create(owner);

      await expect(
        sut.create(auth, {
          albumName: 'Smart with assets',
          kind: AlbumKind.Smart,
          filter: {},
          assetIds: [newUuid()],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should reject a smart album with an empty filter', async () => {
      const owner = UserFactory.create();
      const auth = AuthFactory.create(owner);

      // {} matches the owner's whole timeline - reject it, its degenerate forms, and
      // no-op values the search builder silently ignores.
      for (const filter of [
        {},
        { personIds: [] },
        { visibility: 'timeline' },
        { isNotInAlbum: false },
        { libraryId: null },
      ] as never[]) {
        await expect(
          sut.create(auth, { albumName: 'Smart empty', kind: AlbumKind.Smart, filter }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }

      expect(mocks.album.create).not.toHaveBeenCalled();
    });

    it('should reject a smart album shared with an editor', async () => {
      const owner = UserFactory.create();
      const auth = AuthFactory.create(owner);

      await expect(
        sut.create(auth, {
          albumName: 'Smart with editor',
          kind: AlbumKind.Smart,
          filter: {},
          albumUsers: [{ userId: newUuid(), role: AlbumUserRole.Editor }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.create).not.toHaveBeenCalled();
    });

    it('should reject a smart album shared with a second owner', async () => {
      const owner = UserFactory.create();
      const auth = AuthFactory.create(owner);

      await expect(
        sut.create(auth, {
          albumName: 'Smart with second owner',
          kind: AlbumKind.Smart,
          filter: {},
          albumUsers: [{ userId: newUuid(), role: AlbumUserRole.Owner }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.create).not.toHaveBeenCalled();
    });

    it('should reject a regular album that includes a filter', async () => {
      const owner = UserFactory.create();
      const auth = AuthFactory.create(owner);

      await expect(
        sut.create(auth, {
          albumName: 'Bogus',
          filter: { personIds: [newUuid()] },
        } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should reject a smart album without a filter', async () => {
      const owner = UserFactory.create();
      const auth = AuthFactory.create(owner);

      await expect(
        sut.create(auth, {
          albumName: 'No filter',
          kind: AlbumKind.Smart,
        } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('creates album', async () => {
      const assetId = newUuid();
      const albumUser = { userId: newUuid(), role: AlbumUserRole.Editor };
      const album = AlbumFactory.from({ albumName: 'test', description: 'description' })
        .asset({ id: assetId }, (asset) => asset.exif())
        .albumUser(albumUser)
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;

      mocks.album.create.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(UserFactory.create(album.albumUsers[0].user));
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));

      await sut.create(AuthFactory.create(owner), {
        albumName: 'test',
        albumUsers: [albumUser],
        description: 'description',
        assetIds: [assetId],
        kind: AlbumKind.Regular,
      });

      expect(mocks.album.create).toHaveBeenCalledWith(
        {
          albumName: 'test',
          description: 'description',
          order: album.order,
          albumThumbnailAssetId: assetId,
          kind: AlbumKind.Regular,
          filter: null,
          containerId: null,
        },
        [assetId],
        [
          { userId: owner.id, role: AlbumUserRole.Owner },
          { userId: albumUser.userId, role: AlbumUserRole.Editor },
        ],
        owner.id,
      );

      expect(mocks.user.get).toHaveBeenCalledWith(albumUser.userId, {});
      expect(mocks.user.getMetadata).toHaveBeenCalledWith(owner.id);
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([assetId]), false);
      expect(mocks.event.emit).toHaveBeenCalledTimes(1);
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumInvite', {
        id: album.id,
        userId: albumUser.userId,
        senderName: owner.name,
      });
    });

    it('creates album with assetOrder from user preferences', async () => {
      const assetId = newUuid();
      const albumUser = { userId: newUuid(), role: AlbumUserRole.Editor };
      const album = AlbumFactory.from()
        .asset({ id: assetId }, (asset) => asset.exif())
        .albumUser(albumUser)
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.create.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.create.mockResolvedValue(album.albumUsers[0]);
      mocks.user.get.mockResolvedValue(UserFactory.create(album.albumUsers[1].user));
      mocks.user.getMetadata.mockResolvedValue([
        {
          key: UserMetadataKey.Preferences,
          value: {
            albums: {
              defaultAssetOrder: AssetOrder.Asc,
            },
          },
        },
      ]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));

      await sut.create(AuthFactory.create(owner), {
        albumName: album.albumName,
        albumUsers: [albumUser],
        description: album.description,
        assetIds: [assetId],
        kind: AlbumKind.Regular,
      });

      expect(mocks.album.create).toHaveBeenCalledWith(
        {
          albumName: album.albumName,
          description: album.description,
          order: 'asc',
          albumThumbnailAssetId: assetId,
          kind: AlbumKind.Regular,
          filter: null,
          containerId: null,
        },
        [assetId],
        [{ userId: owner.id, role: AlbumUserRole.Owner }, albumUser],
        owner.id,
      );

      expect(mocks.user.get).toHaveBeenCalledWith(albumUser.userId, {});
      expect(mocks.user.getMetadata).toHaveBeenCalledWith(owner.id);
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([assetId]), false);
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumInvite', {
        id: album.id,
        userId: albumUser.userId,
        senderName: owner.name,
      });
    });

    it('should require valid userIds', async () => {
      mocks.user.get.mockResolvedValue(void 0);
      await expect(
        sut.create(AuthFactory.create(), {
          albumName: 'Empty album',
          albumUsers: [{ userId: 'unknown-user', role: AlbumUserRole.Editor }],
          kind: AlbumKind.Regular,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.user.get).toHaveBeenCalledWith('unknown-user', {});
      expect(mocks.album.create).not.toHaveBeenCalled();
    });

    it('should only add assets the user is allowed to access', async () => {
      const assetId = newUuid();
      const album = AlbumFactory.from()
        .asset({ id: assetId }, (asset) => asset.exif())
        .albumUser()
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.user.get.mockResolvedValue(album.albumUsers[0].user);
      mocks.album.create.mockResolvedValue(getForAlbum(album));
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));

      await sut.create(AuthFactory.create(owner), {
        albumName: album.albumName,
        description: album.description,
        assetIds: [assetId, 'asset-2'],
        kind: AlbumKind.Regular,
      });

      expect(mocks.album.create).toHaveBeenCalledWith(
        {
          albumName: album.albumName,
          description: album.description,
          order: 'desc',
          albumThumbnailAssetId: assetId,
          kind: AlbumKind.Regular,
          filter: null,
          containerId: null,
        },
        [assetId],
        [{ userId: owner.id, role: AlbumUserRole.Owner }],
        owner.id,
      );
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([assetId, 'asset-2']), false);
    });

    it('should deduplicate owner from albumUsers on create', async () => {
      const auth = AuthFactory.create();
      const album = AlbumFactory.from().build();
      mocks.album.create.mockResolvedValue(getForAlbum(album));
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());

      await sut.create(auth, {
        albumName: 'Empty album',
        albumUsers: [{ userId: auth.user.id, role: AlbumUserRole.Editor }],
        kind: AlbumKind.Regular,
      });

      expect(mocks.user.get).not.toHaveBeenCalled();
      expect(mocks.album.create).toHaveBeenCalledWith(
        expect.objectContaining({ albumName: 'Empty album' }),
        [],
        [{ userId: auth.user.id, role: AlbumUserRole.Owner }],
        auth.user.id,
      );
    });

    it('creates album with containerId pointing to owned folder', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const containerId = newUuid();
      mocks.album.create.mockResolvedValue(getForAlbum({ ...album, containerId }));
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.albumContainer.getById.mockResolvedValue({
        id: containerId,
        ownerId: owner.id,
        name: 'Family',
        parentId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        updateId: newUuid(),
      });

      await sut.create(AuthFactory.create(owner), { albumName: 'In Folder', containerId, kind: AlbumKind.Regular });

      expect(mocks.album.create).toHaveBeenCalledWith(
        expect.objectContaining({ albumName: 'In Folder', containerId, kind: AlbumKind.Regular }),
        [],
        [{ userId: owner.id, role: AlbumUserRole.Owner }],
        owner.id,
        structureLockedTxMock,
      );
      expect(mocks.albumContainer.withStructureLock).toHaveBeenCalledWith(owner.id, expect.any(Function));
      expect(mocks.albumContainer.getById).toHaveBeenCalledWith(containerId, structureLockedTxMock);
    });

    it('judges a hidden destination folder on the structure transaction and creates nothing', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const containerId = newUuid();
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.lock.isContainerHiddenForViewer.mockResolvedValue(true);

      await expect(
        sut.create(AuthFactory.create(owner), { albumName: 'In Folder', containerId, kind: AlbumKind.Regular }),
      ).rejects.toThrow(new BadRequestException('Not found or no albumContainer.read access'));
      expect(mocks.lock.isContainerHiddenForViewer).toHaveBeenCalledWith(owner.id, containerId, structureLockedTxMock);
      expect(mocks.album.create).not.toHaveBeenCalled();
    });

    it("rejects create with containerId pointing to another user's folder", async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const otherOwner = UserFactory.create();
      const containerId = newUuid();
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.albumContainer.getById.mockResolvedValue({
        id: containerId,
        ownerId: otherOwner.id,
        name: 'Other',
        parentId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        updateId: newUuid(),
      });

      await expect(
        sut.create(AuthFactory.create(owner), { albumName: 'In Folder', containerId, kind: AlbumKind.Regular }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.album.create).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('should block updating an album the viewer has locked away (non-elevated session)', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.lock.isAlbumHiddenForViewer.mockResolvedValue(true);

      await expect(sut.update(AuthFactory.create(owner), album.id, { albumName: 'new name' })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('does not write back an unchanged filter, so a paused ordinary save cannot undo a newer PIN-authorized edit', async () => {
      const album = AlbumFactory.create({ kind: AlbumKind.Smart, filter: { isFavorite: false } });
      const owner = album.albumUsers[0].user;
      const ordinary = AuthFactory.from(owner).session({ hasElevatedPermission: false }).build();
      const elevated = AuthFactory.from(owner).session({ hasElevatedPermission: true }).build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
      mocks.lock.isAlbumHiddenForViewer.mockResolvedValue(false);
      mocks.user.getForPinCode.mockResolvedValue({ pinCode: 'configured-pin' } as never);
      mocks.lock.hasAnyLocks.mockResolvedValue(true);
      let row = structuredClone(album);
      mocks.album.getById.mockImplementation(() => Promise.resolve(structuredClone(row) as never));
      let ordinaryAtSave!: () => void;
      const reachedSave = new Promise<void>((resolve) => (ordinaryAtSave = resolve));
      let releaseSave!: () => void;
      const saveReleased = new Promise<void>((resolve) => (releaseSave = resolve));
      mocks.album.update.mockImplementation(async (_id, changes) => {
        if (changes.description === 'ordinary rename') {
          ordinaryAtSave();
          await saveReleased;
        }
        row = { ...row, ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) };
        return structuredClone(row) as never;
      });

      // ordinary session re-sends the stored filter A alongside a metadata change, then pauses at the write
      const normalSave = sut.update(ordinary, album.id, {
        description: 'ordinary rename',
        filter: { isFavorite: false },
      });
      await reachedSave;
      expect(mocks.user.getForPinCode).not.toHaveBeenCalled();
      // an elevated session commits filter B in the meantime
      await sut.update(elevated, album.id, { filter: { isFavorite: true } });
      releaseSave();
      await normalSave;

      expect(row.filter).toEqual({ isFavorite: true });
      expect(row.description).toBe('ordinary rename');
      expect(mocks.album.update.mock.calls[0][1]).not.toHaveProperty('filter');
    });

    it('should allow updating a locked album in an elevated session', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const auth = AuthFactory.from(owner).session({ hasElevatedPermission: true }).build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.lock.isAlbumHiddenForViewer.mockResolvedValue(true);
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));

      await sut.update(auth, album.id, { albumName: 'new name' });

      expect(mocks.album.update).toHaveBeenCalled();
      // Elevated sessions never consult the hidden state at all.
      expect(mocks.lock.isAlbumHiddenForViewer).not.toHaveBeenCalled();
    });

    it('should prevent updating an album that does not exist', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.album.getById.mockResolvedValue(void 0);

      await expect(
        sut.update(AuthFactory.create(), 'invalid-id', {
          albumName: 'Album',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should prevent updating a not owned album (shared with auth user)', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(
        sut.update(AuthFactory.create(owner), album.id, { albumName: 'new album name' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should require a valid thumbnail asset id', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValue(new Set());

      await expect(
        sut.update(AuthFactory.create(owner), album.id, { albumThumbnailAssetId: 'not-in-album' }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.getAssetIds).toHaveBeenCalledWith(album.id, ['not-in-album']);
      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should allow the owner to update the album', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));

      await sut.update(AuthFactory.create(owner), album.id, { albumName: 'new album name' });

      expect(mocks.album.update).toHaveBeenCalledTimes(1);
      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        { id: album.id, albumName: 'new album name' },
        owner.id,
      );
    });

    it('should reject changing the album kind', async () => {
      const owner = UserFactory.create();
      const auth = AuthFactory.create(owner);
      const album = AlbumFactory.from().owner(owner).kind(AlbumKind.Regular).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));

      await expect(sut.update(auth, album.id, { kind: AlbumKind.Smart } as any)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('should reject setting a filter on a regular album', async () => {
      const owner = UserFactory.create();
      const auth = AuthFactory.create(owner);
      const album = AlbumFactory.from().owner(owner).kind(AlbumKind.Regular).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));

      await expect(sut.update(auth, album.id, { filter: { personIds: [newUuid()] } })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('should update the filter on a smart album', async () => {
      const album = AlbumFactory.from()
        .kind(AlbumKind.Smart)
        .filter({ personIds: [newUuid()] })
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const auth = AuthFactory.create(owner);
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      const updatedFilter = { tagIds: [newUuid()] };
      mocks.album.update.mockResolvedValue({ ...getForAlbum(album), filter: updatedFilter });

      const result = await sut.update(auth, album.id, { filter: updatedFilter });

      expect(result.filter).toEqual(updatedFilter);
      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        expect.objectContaining({ filter: updatedFilter }),
        owner.id,
      );
      // The cache revision bump happens inside AlbumRepository.update, in the same UPDATE as the filter write.
      expect(mocks.album.markCacheInvalidated).not.toHaveBeenCalled();
    });

    it('should not invalidate the cache when the filter is untouched', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));

      await sut.update(AuthFactory.create(owner), album.id, { albumName: 'new album name' });

      expect(mocks.album.markCacheInvalidated).not.toHaveBeenCalled();
    });

    it('should reject an empty filter update', async () => {
      const album = AlbumFactory.from().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));

      await expect(sut.update(AuthFactory.create(owner), album.id, { filter: {} })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should reject a filter update from a shared user, even an editor', async () => {
      const editor = UserFactory.create();
      const album = AlbumFactory.from()
        .kind(AlbumKind.Smart)
        .filter({ isFavorite: true })
        .albumUser({ userId: editor.id, role: AlbumUserRole.Editor })
        .build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      // AlbumUpdate is granted to shared editors; the filter guard must be stricter.
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));

      await expect(
        sut.update(AuthFactory.create(editor), album.id, { filter: { isFavorite: false } }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('moves album to a folder', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const containerId = newUuid();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumContainer.getById.mockResolvedValue({
        id: containerId,
        ownerId: owner.id,
        name: 'Family',
        parentId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        updateId: newUuid(),
      });
      mocks.album.update.mockResolvedValue(getForAlbum({ ...album, containerId }));

      const result = await sut.update(AuthFactory.create(owner), album.id, { containerId });

      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        expect.objectContaining({ containerId }),
        owner.id,
        structureLockedTxMock,
      );
      expect(result.containerId).toEqual(containerId);
    });

    it('rejects moving album to folder owned by another user', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const otherOwner = UserFactory.create();
      const containerId = newUuid();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumContainer.getById.mockResolvedValue({
        id: containerId,
        ownerId: otherOwner.id,
        name: 'Other',
        parentId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        updateId: newUuid(),
      });

      await expect(sut.update(AuthFactory.create(owner), album.id, { containerId })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('rejects non-owner Editor moving the album to their own folder', async () => {
      const editor = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: editor.id, role: AlbumUserRole.Editor }).build();
      const containerId = newUuid();
      // Editor passes AlbumUpdate (via shared-album access) but is not the owner.
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.update(AuthFactory.create(editor), album.id, { containerId })).rejects.toBeInstanceOf(
        ForbiddenException,
      );

      expect(mocks.albumContainer.getById).not.toHaveBeenCalled();
      expect(mocks.album.update).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    it('should block deleting an album the viewer has locked away (non-elevated session)', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.lock.isAlbumHiddenForViewer.mockResolvedValue(true);

      await expect(sut.delete(AuthFactory.create(owner), album.id)).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.delete).not.toHaveBeenCalled();
    });

    it('should require permissions', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(sut.delete(AuthFactory.create(owner), album.id)).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.delete).not.toHaveBeenCalled();
    });

    it('should not let a shared user delete the album', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(sut.delete(AuthFactory.create(owner), album.id)).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.delete).not.toHaveBeenCalled();
    });

    it('should let the owner delete an album', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await sut.delete(AuthFactory.create(owner), album.id);

      expect(mocks.album.delete).toHaveBeenCalledTimes(1);
      expect(mocks.album.delete).toHaveBeenCalledWith(album.id);
    });
  });

  describe('addUsers', () => {
    it('should throw an error if the auth user is not the owner', async () => {
      const album = AlbumFactory.create();
      const user = UserFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(
        sut.addUsers(AuthFactory.create(user), album.id, { albumUsers: [{ userId: newUuid() }] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should skip if the userId is already added', async () => {
      const userId = newUuid();
      const album = AlbumFactory.from().albumUser({ userId }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      await expect(sut.addUsers(AuthFactory.create(owner), album.id, { albumUsers: [{ userId }] })).resolves.toEqual(
        expect.objectContaining({ id: album.id }),
      );
      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.user.get).not.toHaveBeenCalled();
      expect(mocks.albumUser.create).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should throw an error if the userId does not exist', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(void 0);
      await expect(
        sut.addUsers(AuthFactory.create(owner), album.id, { albumUsers: [{ userId: 'unknown-user' }] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.user.get).toHaveBeenCalledWith('unknown-user', {});
    });

    it('should skip if the userId is the ownerId', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      await expect(
        sut.addUsers(AuthFactory.create(owner), album.id, {
          albumUsers: [{ userId: owner.id }],
        }),
      ).resolves.toEqual(expect.objectContaining({ id: album.id }));
      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.user.get).not.toHaveBeenCalled();
      expect(mocks.albumUser.create).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('should add valid shared users', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const user = UserFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.update.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(user);
      mocks.albumUser.create.mockResolvedValue(AlbumUserFactory.from().album(album).user(user).build());

      await sut.addUsers(AuthFactory.create(owner), album.id, { albumUsers: [{ userId: user.id }] });

      expect(mocks.albumUser.create).toHaveBeenCalledWith({
        userId: user.id,
        albumId: album.id,
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumInvite', {
        id: album.id,
        userId: user.id,
        senderName: owner.name,
      });
    });

    it('should reject adding an editor to a smart album', async () => {
      const album = AlbumFactory.from().albumUser().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const user = UserFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.addUsers(AuthFactory.create(owner), album.id, {
          albumUsers: [{ userId: user.id, role: AlbumUserRole.Editor }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.albumUser.create).not.toHaveBeenCalled();
    });

    it('should default the role to viewer when adding a user to a smart album', async () => {
      const album = AlbumFactory.from().albumUser().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const user = UserFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(user);
      mocks.albumUser.create.mockResolvedValue(AlbumUserFactory.from().album(album).user(user).build());

      await sut.addUsers(AuthFactory.create(owner), album.id, { albumUsers: [{ userId: user.id }] });

      // Without the explicit role the DB default is editor, which a smart album must not allow.
      expect(mocks.albumUser.create).toHaveBeenCalledWith({
        userId: user.id,
        albumId: album.id,
        role: AlbumUserRole.Viewer,
      });
    });

    it('should add new users when already-added users are included', async () => {
      const existingUserId = newUuid();
      const album = AlbumFactory.from().albumUser({ userId: existingUserId }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const user = UserFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.user.get.mockResolvedValue(user);
      mocks.albumUser.create.mockResolvedValue(AlbumUserFactory.from().album(album).user(user).build());

      await sut.addUsers(AuthFactory.create(owner), album.id, {
        albumUsers: [{ userId: existingUserId }, { userId: user.id }],
      });

      expect(mocks.user.get).toHaveBeenCalledTimes(1);
      expect(mocks.user.get).toHaveBeenCalledWith(user.id, {});
      expect(mocks.albumUser.create).toHaveBeenCalledTimes(1);
      expect(mocks.albumUser.create).toHaveBeenCalledWith({
        userId: user.id,
        albumId: album.id,
      });
      expect(mocks.event.emit).toHaveBeenCalledTimes(1);
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumInvite', {
        id: album.id,
        userId: user.id,
        senderName: owner.name,
      });
    });
  });

  describe('removeUser', () => {
    it('should block a sharee removing themselves from an album they locked (non-elevated session)', async () => {
      const sharee = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: sharee.id }).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.lock.isAlbumHiddenForViewer.mockResolvedValue(true);

      await expect(sut.removeUser(AuthFactory.create(sharee), album.id, 'me')).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.albumUser.delete).not.toHaveBeenCalled();
    });

    it('should require a valid album id', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-1']));
      mocks.album.getById.mockResolvedValue(void 0);
      await expect(sut.removeUser(AuthFactory.create(), 'album-1', 'user-1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should remove a shared user from an owned album', async () => {
      const userId = newUuid();
      const album = AlbumFactory.from().albumUser({ userId }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.delete.mockResolvedValue();

      await expect(sut.removeUser(AuthFactory.create(owner), album.id, userId)).resolves.toBeUndefined();

      expect(mocks.albumUser.delete).toHaveBeenCalledTimes(1);
      expect(mocks.albumUser.delete).toHaveBeenCalledWith({ albumId: album.id, userId });
      expect(mocks.album.getById).toHaveBeenCalledWith(album.id, { withAssets: false }, owner.id);
    });

    it('should prevent removing a shared user from a not-owned album (shared with auth user)', async () => {
      const user1 = UserFactory.create();
      const user2 = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user1.id }).albumUser({ userId: user2.id }).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.removeUser(AuthFactory.create(user1), album.id, user2.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.albumUser.delete).not.toHaveBeenCalled();
      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(user1.id, new Set([album.id]));
    });

    it('should allow a shared user to remove themselves', async () => {
      const user1 = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user1.id }).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.delete.mockResolvedValue();

      await sut.removeUser(AuthFactory.create(user1), album.id, user1.id);

      expect(mocks.albumUser.delete).toHaveBeenCalledTimes(1);
      expect(mocks.albumUser.delete).toHaveBeenCalledWith({ albumId: album.id, userId: user1.id });
    });

    it('should allow a shared user to remove themselves using "me"', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id }).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.delete.mockResolvedValue();

      await sut.removeUser(AuthFactory.create(user), album.id, 'me');

      expect(mocks.albumUser.delete).toHaveBeenCalledTimes(1);
      expect(mocks.albumUser.delete).toHaveBeenCalledWith({ albumId: album.id, userId: user.id });
    });

    it('should not allow the owner to be removed', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.removeUser(AuthFactory.create(owner), album.id, owner.id)).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should throw an error for a user not in the album', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.removeUser(AuthFactory.create(owner), album.id, 'user-3')).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.album.update).not.toHaveBeenCalled();
    });
  });

  describe('updateUser', () => {
    it('should update user role', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.update.mockResolvedValue();

      await sut.updateUser(AuthFactory.create(owner), album.id, user.id, { role: AlbumUserRole.Viewer });

      expect(mocks.albumUser.update).toHaveBeenCalledWith(
        { albumId: album.id, userId: user.id },
        { role: AlbumUserRole.Viewer },
      );
    });

    it('should reject promoting a smart album share to editor', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from()
        .albumUser({ userId: user.id, role: AlbumUserRole.Viewer })
        .kind(AlbumKind.Smart)
        .filter({ isFavorite: true })
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.updateUser(AuthFactory.create(owner), album.id, user.id, { role: AlbumUserRole.Editor }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.albumUser.update).not.toHaveBeenCalled();
    });

    it('should reject demoting the smart album owner to viewer', async () => {
      // Demoting the sole owner would leave the smart album with no library to evaluate
      // its filter against.
      const album = AlbumFactory.from().albumUser().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.updateUser(AuthFactory.create(owner), album.id, owner.id, { role: AlbumUserRole.Viewer }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.albumUser.update).not.toHaveBeenCalled();
    });

    it('should allow updating a smart album share to viewer', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from()
        .albumUser({ userId: user.id, role: AlbumUserRole.Viewer })
        .kind(AlbumKind.Smart)
        .filter({ isFavorite: true })
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.albumUser.update.mockResolvedValue();

      await sut.updateUser(AuthFactory.create(owner), album.id, user.id, { role: AlbumUserRole.Viewer });

      expect(mocks.albumUser.update).toHaveBeenCalledWith(
        { albumId: album.id, userId: user.id },
        { role: AlbumUserRole.Viewer },
      );
    });

    it('should reject promoting a smart album share to owner', async () => {
      // A second owner would break the single-owner assumption smart-album evaluation
      // relies on when resolving whose library the filter runs against.
      const user = UserFactory.create();
      const album = AlbumFactory.from()
        .albumUser({ userId: user.id, role: AlbumUserRole.Viewer })
        .kind(AlbumKind.Smart)
        .filter({ isFavorite: true })
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.updateUser(AuthFactory.create(owner), album.id, user.id, { role: AlbumUserRole.Owner }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.albumUser.update).not.toHaveBeenCalled();
    });
  });

  describe('getAlbumInfo', () => {
    it('should get a shared album', async () => {
      const album = AlbumFactory.from().albumUser().build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 1,
          startDate: new Date('1970-01-01'),
          endDate: new Date('1970-01-01'),
          lastModifiedAssetTimestamp: new Date('1970-01-01'),
        },
      ]);

      await sut.get(AuthFactory.create(owner), album.id);

      expect(mocks.album.getById).toHaveBeenCalledWith(album.id, { withAssets: false }, owner.id);
      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([album.id]));
    });

    it('should get a shared album via a shared link', async () => {
      const album = AlbumFactory.from().albumUser().build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 1,
          startDate: new Date('1970-01-01'),
          endDate: new Date('1970-01-01'),
          lastModifiedAssetTimestamp: new Date('1970-01-01'),
        },
      ]);

      const auth = AuthFactory.from().sharedLink().build();
      const result = await sut.get(auth, album.id);

      expect(mocks.album.getById).toHaveBeenCalledWith(album.id, { withAssets: false }, auth.user.id);
      expect(mocks.access.album.checkSharedLinkAccess).toHaveBeenCalledWith(auth.sharedLink!.id, new Set([album.id]));
      // GHSA-jrj8-j4f9-9v85: a shared-link visitor learns nothing about the album's members.
      expect(result).toMatchObject({ albumUsers: [], shared: true, contributorCounts: undefined });
      expect(mocks.album.getContributorCounts).not.toHaveBeenCalled();
    });

    it('should get a shared album via shared with user', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id }).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 1,
          startDate: new Date('1970-01-01'),
          endDate: new Date('1970-01-01'),
          lastModifiedAssetTimestamp: new Date('1970-01-01'),
        },
      ]);

      await sut.get(AuthFactory.create(user), album.id);

      expect(mocks.album.getById).toHaveBeenCalledWith(album.id, { withAssets: false }, user.id);
      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalledWith(
        user.id,
        new Set([album.id]),
        AlbumUserRole.Viewer,
      );
    });

    it('should throw an error for no access', async () => {
      const auth = AuthFactory.create();
      await expect(sut.get(auth, 'album-123')).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(auth.user.id, new Set(['album-123']));
      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalledWith(
        auth.user.id,
        new Set(['album-123']),
        AlbumUserRole.Viewer,
      );
    });

    it('returns search results for smart album when fetching by id', async () => {
      const personId = newUuid();
      const album = AlbumFactory.from()
        .kind(AlbumKind.Smart)
        .filter({ personIds: [personId] })
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const auth = AuthFactory.create(owner);
      const asset = AssetFactory.create({ ownerId: owner.id });

      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mockCacheSource(album);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 1,
          startDate: new Date('1970-01-01'),
          endDate: new Date('1970-01-01'),
          lastModifiedAssetTimestamp: new Date('1970-01-01'),
        },
      ]);
      mocks.search.searchStatistics.mockResolvedValue({ total: 1 });
      mocks.search.searchDateRange.mockResolvedValue({ startDate: null, endDate: null });
      mocks.search.searchMetadata.mockResolvedValue({
        items: [asset],
        hasNextPage: false,
      } as any);

      const result = await sut.get(auth, album.id);

      expect(mocks.search.searchStatistics).toHaveBeenCalledWith(
        expect.objectContaining({ userIds: [owner.id], personIds: [personId] }),
      );
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ userIds: [owner.id], personIds: [personId] }),
      );
      expect(result.assetCount).toBe(1);
    });

    it('returns most recent matching asset as thumbnail for smart album', async () => {
      const album = AlbumFactory.from()
        .kind(AlbumKind.Smart)
        .filter({ personIds: [newUuid()] })
        .build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const auth = AuthFactory.create(owner);
      const recent = AssetFactory.create({ ownerId: owner.id });

      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mockCacheSource(album);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 1,
          startDate: new Date('1970-01-01'),
          endDate: new Date('1970-01-01'),
          lastModifiedAssetTimestamp: new Date('1970-01-01'),
        },
      ]);
      mocks.search.searchStatistics.mockResolvedValue({ total: 1 });
      mocks.search.searchDateRange.mockResolvedValue({ startDate: null, endDate: null });
      mocks.search.searchMetadata.mockResolvedValue({ items: [recent], hasNextPage: false } as any);

      const result = await sut.get(auth, album.id);
      expect(result.albumThumbnailAssetId).toEqual(recent.id);
    });

    it('fails closed when a legacy filter has no effective criteria after sanitization', async () => {
      // A row whose only field was stripped (visibility: locked) must report zero assets,
      // not the owner's entire timeline.
      const album = AlbumFactory.from()
        .kind(AlbumKind.Smart)
        .filter({ visibility: AssetVisibility.Locked as never })
        .build();
      album.cachedAssetCount = 42;
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const auth = AuthFactory.create(owner);

      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mockCacheSource(album);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: album.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);

      const result = await sut.get(auth, album.id);

      expect(result.assetCount).toBe(0);
      expect(result.albumThumbnailAssetId).toBeNull();
      // No search queries run for an unevaluable filter.
      expect(mocks.search.searchStatistics).not.toHaveBeenCalled();
      expect(mocks.search.searchMetadata).not.toHaveBeenCalled();
      // The zeroed metadata is persisted so the list view stops serving stale numbers.
      expect(mocks.album.updateCachedMetadata).toHaveBeenCalledWith(
        album.id,
        album.cacheRevision,
        expect.objectContaining({ cachedAssetCount: 0, cachedThumbnailAssetId: null }),
      );
    });

    it('presents a smart album without a filter as empty instead of serving the cache', async () => {
      const album = AlbumFactory.from().albumUser().kind(AlbumKind.Smart).filter(null).build();
      album.cachedAssetCount = 42;
      album.cachedThumbnailAssetId = newUuid();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: album.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);

      const result = await sut.get(AuthFactory.create(owner), album.id);

      expect(result.assetCount).toBe(0);
      expect(result.albumThumbnailAssetId).toBeNull();
      expect(mocks.search.searchStatistics).not.toHaveBeenCalled();
    });

    it('recomputes smart album cache on get() even when the cache is fresh', async () => {
      // Regression: AlbumService.get used to gate recompute on isSmartAlbumCacheStale.
      // We removed that gate so that single-album views self-heal any stale state we missed
      // via an unhooked write path. This test ensures the gate doesn't come back.
      const album = AlbumFactory.from().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      album.cachedAssetCount = 7;
      album.cacheRevision = 2;
      album.cachedRevision = 2;
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const auth = AuthFactory.create(owner);

      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mockCacheSource(album);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        { albumId: album.id, assetCount: 0, startDate: null, endDate: null, lastModifiedAssetTimestamp: null },
      ]);
      mocks.search.searchStatistics.mockResolvedValue({ total: 0 });
      mocks.search.searchDateRange.mockResolvedValue({ startDate: null, endDate: null });
      mocks.search.searchMetadata.mockResolvedValue({ items: [], hasNextPage: false } as any);

      await sut.get(auth, album.id);

      // Even though the cache is fresh (published under the current revision), we still run a fresh search.
      expect(mocks.search.searchStatistics).toHaveBeenCalledWith(
        expect.objectContaining({ isFavorite: true, userIds: [owner.id] }),
      );
      expect(mocks.search.searchMetadata).toHaveBeenCalledWith(
        { page: 1, size: 1 },
        expect.objectContaining({ isFavorite: true, userIds: [owner.id] }),
      );
    });
  });

  describe('getMapMarkers', () => {
    it('should resolve markers from the filter for a smart album', async () => {
      const album = AlbumFactory.from().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const marker = { id: newUuid(), lat: 1, lon: 2, city: null, state: null, country: null };
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.map.getMapMarkersForSearch.mockResolvedValue([marker]);

      await expect(sut.getMapMarkers(AuthFactory.create(owner), album.id)).resolves.toEqual([marker]);

      expect(mocks.map.getMapMarkersForSearch).toHaveBeenCalledWith(
        expect.objectContaining({ isFavorite: true, userIds: [owner.id] }),
      );
      expect(mocks.map.getAlbumMapMarkers).not.toHaveBeenCalled();
    });

    it('should use album_asset markers for a regular album', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.map.getAlbumMapMarkers.mockResolvedValue([]);

      await expect(sut.getMapMarkers(AuthFactory.create(owner), album.id)).resolves.toEqual([]);

      expect(mocks.map.getAlbumMapMarkers).toHaveBeenCalledWith(album.id);
      expect(mocks.map.getMapMarkersForSearch).not.toHaveBeenCalled();
    });

    it('grants access via cascade folder share', async () => {
      // Cascade access is resolved inside checkSharedAlbumAccess: when the user has access via a
      // folder share rather than a direct album_user row, the access repo still returns the album id.
      const user = UserFactory.create();
      const album = AlbumFactory.from().build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getMetadataForIds.mockResolvedValue([
        {
          albumId: album.id,
          assetCount: 1,
          startDate: new Date('1970-01-01'),
          endDate: new Date('1970-01-01'),
          lastModifiedAssetTimestamp: new Date('1970-01-01'),
        },
      ]);

      const result = await sut.get(AuthFactory.create(user), album.id);

      expect(result.id).toEqual(album.id);
      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalledWith(
        user.id,
        new Set([album.id]),
        AlbumUserRole.Viewer,
      );
    });
  });

  describe('addAssets', () => {
    it('should block adding assets to an album the viewer has locked away (non-elevated session)', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.lock.isAlbumHiddenForViewer.mockResolvedValue(true);

      await expect(sut.addAssets(AuthFactory.create(owner), album.id, { ids: [newUuid()] })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.album.addAssetIds).not.toHaveBeenCalled();
    });

    it('should allow the owner to add assets', async () => {
      const owner = UserFactory.create({ isAdmin: true });
      const album = AlbumFactory.from().owner(owner).build();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset1.id, asset2.id, asset3.id] }),
      ).resolves.toEqual([
        { success: true, id: asset1.id },
        { success: true, id: asset2.id },
        { success: true, id: asset3.id },
      ]);

      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        {
          id: album.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        owner.id,
      );
      expect(mocks.album.addAssetIds).toHaveBeenCalledWith(album.id, [asset1.id, asset2.id, asset3.id]);
    });

    it('should not set the thumbnail if the album has one already', async () => {
      const [asset1, asset2] = [AssetFactory.create(), AssetFactory.create()];
      const album = AlbumFactory.from({ albumThumbnailAssetId: asset1.id }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset2.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await expect(sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset2.id] })).resolves.toEqual([
        { success: true, id: asset2.id },
      ]);

      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        {
          id: album.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        owner.id,
      );
      expect(mocks.album.addAssetIds).toHaveBeenCalled();
    });

    it('should allow a shared user to add assets', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Editor }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssets(AuthFactory.create(user), album.id, { ids: [asset1.id, asset2.id, asset3.id] }),
      ).resolves.toEqual([
        { success: true, id: asset1.id },
        { success: true, id: asset2.id },
        { success: true, id: asset3.id },
      ]);

      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        {
          id: album.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        user.id,
      );
      expect(mocks.album.addAssetIds).toHaveBeenCalledWith(album.id, [asset1.id, asset2.id, asset3.id]);
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: album.id,
        userIds: album.albumUsers.map(({ user }) => user.id),
        recipientIds: [owner.id],
      });
    });

    it('should not allow a shared user with viewer access to add assets', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Viewer }).build();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.addAssets(AuthFactory.create(user), album.id, { ids: [asset1.id, asset2.id, asset3.id] }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should allow adding assets shared via partner sharing', async () => {
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const asset = AssetFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkPartnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await expect(sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual([
        { success: true, id: asset.id },
      ]);

      expect(mocks.album.update).toHaveBeenCalledWith(
        album.id,
        {
          id: album.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset.id,
        },
        owner.id,
      );
      expect(mocks.access.asset.checkPartnerAccess).toHaveBeenCalledWith(owner.id, new Set([asset.id]));
    });

    it('should skip duplicate assets', async () => {
      const asset = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set([asset.id]));

      await expect(sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual([
        { success: false, id: asset.id, error: BulkIdErrorReason.DUPLICATE },
      ]);

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should skip assets not shared with user', async () => {
      const asset = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set());

      await expect(sut.addAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual([
        { success: false, id: asset.id, error: BulkIdErrorReason.NO_PERMISSION },
      ]);

      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(owner.id, new Set([asset.id]), false);
      expect(mocks.access.asset.checkPartnerAccess).toHaveBeenCalledWith(owner.id, new Set([asset.id]));
    });

    it('should not allow unauthorized access to the album', async () => {
      const user = UserFactory.create();
      const album = AlbumFactory.create();
      const asset = AssetFactory.create({ ownerId: user.id });
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(sut.addAssets(AuthFactory.create(user), album.id, { ids: [asset.id] })).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalled();
      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalled();
    });

    it('should not allow unauthorized shared link access to the album', async () => {
      const album = AlbumFactory.create();
      const asset = AssetFactory.create();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));

      await expect(
        sut.addAssets(AuthFactory.from().sharedLink({ allowUpload: true }).build(), album.id, { ids: [asset.id] }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.access.album.checkSharedLinkAccess).toHaveBeenCalled();
    });

    it('should reject adding assets to a smart album', async () => {
      const owner = UserFactory.create();
      const auth = AuthFactory.create(owner);
      const album = AlbumFactory.from().owner(owner).kind(AlbumKind.Smart).filter({}).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));

      await expect(sut.addAssets(auth, album.id, { ids: [newUuid()] })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('addAssetsToAlbums', () => {
    it('should allow the owner to add assets', async () => {
      const album1 = AlbumFactory.create();
      const { user: owner } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.create();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([album1.id, album2.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({ success: true, error: undefined });

      expect(mocks.album.update).toHaveBeenCalledTimes(2);
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        1,
        album1.id,
        {
          id: album1.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        owner.id,
      );
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        2,
        album2.id,
        {
          id: album2.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        owner.id,
      );
      expect(mocks.album.addAssetIdsToAlbums).toHaveBeenCalledWith([
        { albumId: album1.id, assetId: asset1.id },
        { albumId: album1.id, assetId: asset2.id },
        { albumId: album1.id, assetId: asset3.id },
        { albumId: album2.id, assetId: asset1.id },
        { albumId: album2.id, assetId: asset2.id },
        { albumId: album2.id, assetId: asset3.id },
      ]);
    });

    it('should not set the thumbnail if the album has one already', async () => {
      const asset = AssetFactory.create();
      const album1 = AlbumFactory.from({ albumThumbnailAssetId: asset.id }).build();
      const { user: owner } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.from({ albumThumbnailAssetId: asset.id }).build();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([album1.id, album2.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({ success: true, error: undefined });

      expect(mocks.album.update).toHaveBeenCalledTimes(2);
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        1,
        album1.id,
        {
          id: album1.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset.id,
        },
        owner.id,
      );
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        2,
        album2.id,
        {
          id: album2.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset.id,
        },
        owner.id,
      );
      expect(mocks.album.addAssetIdsToAlbums).toHaveBeenCalledWith([
        { albumId: album1.id, assetId: asset1.id },
        { albumId: album1.id, assetId: asset2.id },
        { albumId: album1.id, assetId: asset3.id },
        { albumId: album2.id, assetId: asset1.id },
        { albumId: album2.id, assetId: asset2.id },
        { albumId: album2.id, assetId: asset3.id },
      ]);
    });

    it('should allow a shared user to add assets', async () => {
      const user = UserFactory.create();
      const album1 = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Editor }).build();
      const { user: owner1 } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Editor }).build();
      const { user: owner2 } = album2.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValueOnce(new Set([album1.id, album2.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(user), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({ success: true, error: undefined });

      expect(mocks.album.update).toHaveBeenCalledTimes(2);
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        1,
        album1.id,
        {
          id: album1.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        user.id,
      );
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        2,
        album2.id,
        {
          id: album2.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        user.id,
      );
      expect(mocks.album.addAssetIdsToAlbums).toHaveBeenCalledWith([
        { albumId: album1.id, assetId: asset1.id },
        { albumId: album1.id, assetId: asset2.id },
        { albumId: album1.id, assetId: asset3.id },
        { albumId: album2.id, assetId: asset1.id },
        { albumId: album2.id, assetId: asset2.id },
        { albumId: album2.id, assetId: asset3.id },
      ]);
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: album1.id,
        userIds: album1.albumUsers.map(({ user }) => user.id),
        recipientIds: [owner1.id],
      });
      expect(mocks.event.emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: album2.id,
        userIds: album2.albumUsers.map(({ user }) => user.id),
        recipientIds: [owner2.id],
      });
    });

    it('should not allow a shared user with viewer access to add assets', async () => {
      const user = UserFactory.create();
      const album1 = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Viewer }).build();
      const album2 = AlbumFactory.from().albumUser({ userId: user.id, role: AlbumUserRole.Viewer }).build();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(user), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({
        success: false,
        error: BulkIdErrorReason.NO_PERMISSION,
      });

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should allow adding assets shared via partner sharing', async () => {
      const user = UserFactory.create();
      const album1 = AlbumFactory.create();
      const { user: owner } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.create();
      const [asset1, asset2, asset3] = [
        AssetFactory.create({ ownerId: user.id }),
        AssetFactory.create({ ownerId: user.id }),
        AssetFactory.create({ ownerId: user.id }),
      ];
      mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([album1.id, album2.id]));
      mocks.access.asset.checkPartnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({ success: true, error: undefined });

      expect(mocks.album.update).toHaveBeenCalledTimes(2);
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        1,
        album1.id,
        {
          id: album1.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        owner.id,
      );
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        2,
        album2.id,
        {
          id: album2.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        owner.id,
      );
      expect(mocks.album.addAssetIdsToAlbums).toHaveBeenCalledWith([
        { albumId: album1.id, assetId: asset1.id },
        { albumId: album1.id, assetId: asset2.id },
        { albumId: album1.id, assetId: asset3.id },
        { albumId: album2.id, assetId: asset1.id },
        { albumId: album2.id, assetId: asset2.id },
        { albumId: album2.id, assetId: asset3.id },
      ]);
      expect(mocks.access.asset.checkPartnerAccess).toHaveBeenCalledWith(
        owner.id,
        new Set([asset1.id, asset2.id, asset3.id]),
      );
    });

    it('should skip some duplicate assets', async () => {
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      const album1 = AlbumFactory.create();
      const { user: owner } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.create();

      mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([album1.id, album2.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getAssetIds
        .mockResolvedValueOnce(new Set([asset1.id, asset2.id, asset3.id]))
        .mockResolvedValueOnce(new Set());
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({ success: true, error: undefined });

      expect(mocks.album.update).toHaveBeenCalledTimes(1);
      expect(mocks.album.update).toHaveBeenNthCalledWith(
        1,
        album2.id,
        {
          id: album2.id,
          updatedAt: expect.any(Date),
          albumThumbnailAssetId: asset1.id,
        },
        owner.id,
      );
      expect(mocks.album.addAssetIdsToAlbums).toHaveBeenCalledWith([
        { albumId: album2.id, assetId: asset1.id },
        { albumId: album2.id, assetId: asset2.id },
        { albumId: album2.id, assetId: asset3.id },
      ]);
    });

    it('should skip all duplicate assets', async () => {
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      const album1 = AlbumFactory.create();
      const { user: owner } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.create();
      mocks.access.album.checkOwnerAccess
        .mockResolvedValueOnce(new Set([album1.id]))
        .mockResolvedValueOnce(new Set([album2.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValue(new Set([asset1.id, asset2.id, asset3.id]));

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({
        success: false,
        error: BulkIdErrorReason.DUPLICATE,
      });

      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.album.addAssetIds).not.toHaveBeenCalled();
    });

    it('should skip assets not shared with user', async () => {
      const user = UserFactory.create();
      const album1 = AlbumFactory.create();
      const { user: owner } = album1.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const album2 = AlbumFactory.create();
      const [asset1, asset2, asset3] = [
        AssetFactory.create({ ownerId: user.id }),
        AssetFactory.create({ ownerId: user.id }),
        AssetFactory.create({ ownerId: user.id }),
      ];
      mocks.access.album.checkSharedAlbumAccess
        .mockResolvedValueOnce(new Set([album1.id]))
        .mockResolvedValueOnce(new Set([album2.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));
      mocks.album.getAssetIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({
        success: false,
        error: BulkIdErrorReason.NO_PERMISSION,
      });

      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.album.addAssetIds).not.toHaveBeenCalled();
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
        owner.id,
        new Set([asset1.id, asset2.id, asset3.id]),
        false,
      );
      expect(mocks.access.asset.checkPartnerAccess).toHaveBeenCalledWith(
        owner.id,
        new Set([asset1.id, asset2.id, asset3.id]),
      );
    });

    it('should skip smart albums', async () => {
      const smartAlbum = AlbumFactory.from().albumUser().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      const { user: owner } = smartAlbum.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const regularAlbum = AlbumFactory.create();
      const asset = AssetFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([smartAlbum.id, regularAlbum.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById
        .mockResolvedValueOnce(getForAlbum(smartAlbum))
        .mockResolvedValueOnce(getForAlbum(regularAlbum));
      mocks.album.getAssetIds.mockResolvedValue(new Set());

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [smartAlbum.id, regularAlbum.id],
          assetIds: [asset.id],
        }),
      ).resolves.toEqual({ success: true, error: undefined });

      // Only the regular album receives the asset.
      expect(mocks.album.addAssetIdsToAlbums).toHaveBeenCalledWith([{ albumId: regularAlbum.id, assetId: asset.id }]);
    });

    it('should return NO_PERMISSION when every target album is smart', async () => {
      const smartAlbum = AlbumFactory.from().albumUser().kind(AlbumKind.Smart).filter({ isFavorite: true }).build();
      const { user: owner } = smartAlbum.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      const asset = AssetFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValueOnce(new Set([smartAlbum.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(smartAlbum));

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(owner), {
          albumIds: [smartAlbum.id],
          assetIds: [asset.id],
        }),
      ).resolves.toEqual({ success: false, error: BulkIdErrorReason.NO_PERMISSION });

      expect(mocks.album.addAssetIdsToAlbums).not.toHaveBeenCalled();
      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should not allow unauthorized access to the albums', async () => {
      const user = UserFactory.create();
      const album1 = AlbumFactory.create();
      const album2 = AlbumFactory.create();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));

      await expect(
        sut.addAssetsToAlbums(AuthFactory.create(user), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({
        success: false,
        error: BulkIdErrorReason.NO_PERMISSION,
      });

      expect(mocks.album.update).not.toHaveBeenCalled();
      expect(mocks.album.addAssetIds).not.toHaveBeenCalled();
      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalled();
      expect(mocks.access.album.checkSharedAlbumAccess).toHaveBeenCalled();
    });

    it('should not allow unauthorized shared link access to the album', async () => {
      const album1 = AlbumFactory.create();
      const album2 = AlbumFactory.create();
      const [asset1, asset2, asset3] = [AssetFactory.create(), AssetFactory.create(), AssetFactory.create()];
      mocks.album.getById.mockResolvedValueOnce(getForAlbum(album1)).mockResolvedValueOnce(getForAlbum(album2));

      await expect(
        sut.addAssetsToAlbums(AuthFactory.from().sharedLink({ allowUpload: true }).build(), {
          albumIds: [album1.id, album2.id],
          assetIds: [asset1.id, asset2.id, asset3.id],
        }),
      ).resolves.toEqual({
        success: false,
        error: BulkIdErrorReason.NO_PERMISSION,
      });

      expect(mocks.access.album.checkSharedLinkAccess).toHaveBeenCalled();
    });
  });

  describe('removeAssets', () => {
    it('should allow the owner to remove assets', async () => {
      const asset = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValue(new Set([asset.id]));

      await expect(sut.removeAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual([
        { success: true, id: asset.id },
      ]);

      expect(mocks.album.removeAssetIds).toHaveBeenCalledWith(album.id, [asset.id]);
    });

    it('should skip assets not in the album', async () => {
      const asset = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValue(new Set());

      await expect(sut.removeAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual([
        { success: false, id: asset.id, error: BulkIdErrorReason.NOT_FOUND },
      ]);

      expect(mocks.album.update).not.toHaveBeenCalled();
    });

    it('should allow owner to remove all assets from the album', async () => {
      const asset = AssetFactory.create();
      const album = AlbumFactory.create();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValue(new Set([asset.id]));

      await expect(sut.removeAssets(AuthFactory.create(owner), album.id, { ids: [asset.id] })).resolves.toEqual([
        { success: true, id: asset.id },
      ]);
    });

    it('should reset the thumbnail if it is removed', async () => {
      const asset1 = AssetFactory.create();
      const asset2 = AssetFactory.create();
      const album = AlbumFactory.from({ albumThumbnailAssetId: asset1.id }).build();
      const { user: owner } = album.albumUsers.find(({ role }) => role === AlbumUserRole.Owner)!;
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset1.id]));
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.album.getAssetIds.mockResolvedValue(new Set([asset1.id, asset2.id]));

      await expect(sut.removeAssets(AuthFactory.create(owner), album.id, { ids: [asset1.id] })).resolves.toEqual([
        { success: true, id: asset1.id },
      ]);

      expect(mocks.album.updateThumbnails).toHaveBeenCalled();
    });

    it('should reject removing assets from a smart album', async () => {
      const owner = UserFactory.create();
      const auth = AuthFactory.create(owner);
      const album = AlbumFactory.from().owner(owner).kind(AlbumKind.Smart).filter({}).build();
      mocks.album.getById.mockResolvedValue(getForAlbum(album));
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));

      await expect(sut.removeAssets(auth, album.id, { ids: [newUuid()] })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // // it('removes assets from shared album (shared with auth user)', async () => {
  // //   const albumEntity = _getOwnedSharedAlbum();
  // //   albumRepositoryMock.get.mockImplementation(() => Promise.resolve<AlbumEntity>(albumEntity));
  // //   albumRepositoryMock.removeAssets.mockImplementation(() => Promise.resolve<AlbumEntity>(albumEntity));

  // //   await expect(
  // //     sut.removeAssetsFromAlbum(
  // //       auth,
  // //       {
  // //         ids: ['1'],
  // //       },
  // //       albumEntity.id,
  // //     ),
  // //   ).resolves.toBeUndefined();
  // //   expect(albumRepositoryMock.removeAssets).toHaveBeenCalledTimes(1);
  // //   expect(albumRepositoryMock.removeAssets).toHaveBeenCalledWith(albumEntity, {
  // //     ids: ['1'],
  // //   });
  // // });

  // it('prevents removing assets from a not owned / shared album', async () => {
  //   const albumEntity = _getNotOwnedNotSharedAlbum();

  //   const albumResponse: AddAssetsResponseDto = {
  //     alreadyInAlbum: [],
  //     successfullyAdded: 1,
  //   };

  //   const albumId = albumEntity.id;

  //   albumRepositoryMock.get.mockImplementation(() => Promise.resolve<AlbumEntity>(albumEntity));
  //   albumRepositoryMock.addAssets.mockImplementation(() => Promise.resolve<AddAssetsResponseDto>(albumResponse));

  //   await expect(sut.removeAssets(auth, albumId, { ids: ['1'] })).rejects.toBeInstanceOf(ForbiddenException);
  // });

  describe('invalidateSmartAlbumsForAssetsSafe', () => {
    it('invalidates every smart album of the owner, regardless of filter match', async () => {
      // Blanket on purpose: a write can REMOVE an asset from an album's matches
      // (unfavorite, untag, trash), which a post-write match check cannot detect.
      const ownerId = newUuid();
      const albumA = newUuid();
      const albumB = newUuid();
      mocks.album.getSmartAlbumsForOwner.mockResolvedValue([
        { id: albumA, filter: { isFavorite: true } },
        { id: albumB, filter: { rating: 5 } },
      ] as any);

      await sut.invalidateSmartAlbumsForAssetsSafe(ownerId, [newUuid()]);

      expect(mocks.album.markCacheInvalidated).toHaveBeenCalledTimes(1);
      const [ids] = mocks.album.markCacheInvalidated.mock.calls[0];
      expect(ids).toEqual([albumA, albumB]);
      // No per-album match queries on the write path.
      expect(mocks.search.searchMetadata).not.toHaveBeenCalled();
    });

    it('does nothing when the asset list is empty', async () => {
      await sut.invalidateSmartAlbumsForAssetsSafe(newUuid(), []);
      expect(mocks.album.getSmartAlbumsForOwner).not.toHaveBeenCalled();
      expect(mocks.album.markCacheInvalidated).not.toHaveBeenCalled();
    });

    it('does nothing when the owner has no smart albums', async () => {
      mocks.album.getSmartAlbumsForOwner.mockResolvedValue([]);
      await sut.invalidateSmartAlbumsForAssetsSafe(newUuid(), [newUuid()]);
      expect(mocks.album.markCacheInvalidated).not.toHaveBeenCalled();
    });
  });

  describe('invalidateSmartAlbumsForAssetIdsSafe', () => {
    it('invalidates each distinct owner once', async () => {
      const owner1 = newUuid();
      const owner2 = newUuid();
      const assets = [
        { id: newUuid(), ownerId: owner1 },
        { id: newUuid(), ownerId: owner1 },
        { id: newUuid(), ownerId: owner2 },
      ];
      mocks.asset.getByIds.mockResolvedValue(assets as any);
      mocks.album.getSmartAlbumsForOwner.mockResolvedValue([{ id: newUuid(), filter: { isFavorite: true } }] as any);

      await sut.invalidateSmartAlbumsForAssetIdsSafe(assets.map(({ id }) => id));

      expect(mocks.album.getSmartAlbumsForOwner).toHaveBeenCalledTimes(2);
      expect(mocks.album.getSmartAlbumsForOwner).toHaveBeenCalledWith(owner1);
      expect(mocks.album.getSmartAlbumsForOwner).toHaveBeenCalledWith(owner2);
    });
  });

  describe('invalidateSmartAlbumsForPersonMerge', () => {
    it('bumps the cache revision of smart albums that filter on either merged person id', async () => {
      const ownerId = newUuid();
      const sourceId = newUuid();
      const targetId = newUuid();
      const matchingAlbumId = newUuid();
      mocks.album.getSmartAlbumsForOwnerByPersonIds.mockResolvedValue([{ id: matchingAlbumId }]);

      await sut.invalidateSmartAlbumsForPersonMerge(ownerId, [sourceId, targetId]);

      expect(mocks.album.getSmartAlbumsForOwnerByPersonIds).toHaveBeenCalledWith(ownerId, [sourceId, targetId]);
      expect(mocks.album.markCacheInvalidated).toHaveBeenCalledWith([matchingAlbumId]);
    });

    it('is a no-op when no smart albums reference the merged persons', async () => {
      mocks.album.getSmartAlbumsForOwnerByPersonIds.mockResolvedValue([]);

      await sut.invalidateSmartAlbumsForPersonMerge(newUuid(), [newUuid(), newUuid()]);

      expect(mocks.album.markCacheInvalidated).not.toHaveBeenCalled();
    });

    it('is a no-op when no person ids are supplied', async () => {
      await sut.invalidateSmartAlbumsForPersonMerge(newUuid(), []);

      expect(mocks.album.getSmartAlbumsForOwnerByPersonIds).not.toHaveBeenCalled();
      expect(mocks.album.markCacheInvalidated).not.toHaveBeenCalled();
    });
  });

  describe('invalidateAllSmartAlbumsByPersonFilter', () => {
    it('delegates to the repository to bump cache for all person-filtered smart albums', async () => {
      await sut.invalidateAllSmartAlbumsByPersonFilter();

      expect(mocks.album.markAllSmartAlbumsWithPersonFilterInvalidated).toHaveBeenCalledTimes(1);
      expect(mocks.album.markAllSmartAlbumsWithPersonFilterInvalidated).toHaveBeenCalledWith();
    });

    it('safe variant swallows repository errors and logs', async () => {
      mocks.album.markAllSmartAlbumsWithPersonFilterInvalidated.mockRejectedValueOnce(new Error('boom'));

      await expect(sut.invalidateAllSmartAlbumsByPersonFilterSafe()).resolves.toBeUndefined();
    });
  });
});
