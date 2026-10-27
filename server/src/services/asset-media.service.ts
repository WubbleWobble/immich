import { BadRequestException, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import sanitize from 'sanitize-filename';
import type { UploadFile, UploadRequest } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { Asset, AuthSharedLink } from 'src/database.js';
import {
  AssetBulkUploadCheckResponseDto,
  AssetMediaResponseDto,
  AssetMediaStatus,
  AssetRejectReason,
  AssetUploadAction,
} from 'src/dtos/asset-media-response.dto.js';
import {
  AssetBulkUploadCheckDto,
  AssetMediaCreateDto,
  AssetMediaOptionsDto,
  AssetMediaSize,
  UploadFieldName,
} from 'src/dtos/asset-media.dto.js';
import { AssetDownloadOriginalDto } from 'src/dtos/asset.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  AlbumKind,
  AssetFileType,
  AssetVisibility,
  CacheControl,
  ChecksumAlgorithm,
  JobName,
  Permission,
  StorageFolder,
} from 'src/enum.js';
import { AuthRequest } from 'src/middleware/auth.guard.js';
import { BaseService } from 'src/services/base.service.js';
import { LockService } from 'src/services/lock.service.js';
import { requireUploadAccess } from 'src/utils/access.js';
import { asUploadRequest, onBeforeLink, rejectLegacyLockedVisibility } from 'src/utils/asset.util.js';
import { isAssetChecksumConstraint } from 'src/utils/database.js';
import { ImmichFileResponse, getFileNameWithoutExtension, getFilenameExtension } from 'src/utils/file.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { fromChecksum } from 'src/utils/request.js';

export interface AssetMediaRedirectResponse {
  targetSize: AssetMediaSize | 'original';
}

@Injectable()
export class AssetMediaService extends BaseService {
  async getUploadAssetIdByChecksum(auth: AuthDto, checksum?: string): Promise<AssetMediaResponseDto | undefined> {
    if (!checksum) {
      return;
    }

    await this.requireAccess({ auth, permission: Permission.AssetUpload, ids: [auth.user.id] });

    const assetId = await this.assetRepository.getUploadAssetIdByChecksum(auth.user.id, fromChecksum(checksum));
    // Fork (7A.8a, R49): never name a hidden asset; the upload proceeds and takes the checksum-constraint path below.
    if (!assetId || (await this.getHiddenDuplicate(auth, assetId)) === 'ungranted') {
      return;
    }

    return { id: assetId, status: AssetMediaStatus.DUPLICATE };
  }

  canUploadFile({ auth, fieldName, file, body }: UploadRequest): true {
    requireUploadAccess(auth);

    const filename = body.filename || file.originalName;

    switch (fieldName) {
      case UploadFieldName.ASSET_DATA: {
        if (mimeTypes.isAsset(filename)) {
          return true;
        }
        break;
      }

      case UploadFieldName.SIDECAR_DATA: {
        if (mimeTypes.isSidecar(filename)) {
          return true;
        }
        break;
      }

      case UploadFieldName.PROFILE_DATA: {
        if (mimeTypes.isProfile(filename)) {
          return true;
        }
        break;
      }
    }

    this.logger.error(`Unsupported file type ${filename}`);
    throw new BadRequestException(`Unsupported file type ${filename}`);
  }

  getUploadFilename({ auth, fieldName, file, body }: UploadRequest): string {
    requireUploadAccess(auth);

    const extension = getFilenameExtension(body.filename || file.originalName);
    const lookup = {
      [UploadFieldName.ASSET_DATA]: extension,
      [UploadFieldName.SIDECAR_DATA]: '.xmp',
      [UploadFieldName.PROFILE_DATA]: extension,
    };

    return sanitize(`${file.uuid}${lookup[fieldName]}`);
  }

  getUploadFolder({ auth, fieldName, file }: UploadRequest): string {
    auth = requireUploadAccess(auth);

    let folder = StorageCore.getNestedFolder(StorageFolder.Upload, auth.user.id, file.uuid);
    if (fieldName === UploadFieldName.PROFILE_DATA) {
      folder = StorageCore.getFolderLocation(StorageFolder.Profile, auth.user.id);
    }

    this.storageRepository.mkdirSync(folder);

    return folder;
  }

  async onUploadError(request: AuthRequest, file: Express.Multer.File) {
    const uploadFilename = this.getUploadFilename(asUploadRequest(request, file));
    const uploadFolder = this.getUploadFolder(asUploadRequest(request, file));
    const uploadPath = `${uploadFolder}/${uploadFilename}`;

    await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [uploadPath] } });
  }

  async uploadAsset(
    auth: AuthDto,
    dto: AssetMediaCreateDto,
    file: UploadFile,
    sidecarFile?: UploadFile,
  ): Promise<AssetMediaResponseDto> {
    let asset: Asset | undefined;
    try {
      rejectLegacyLockedVisibility(dto.visibility);
      await this.requireAccess({
        auth,
        permission: Permission.AssetUpload,
        // do not need an id here, but the interface requires it
        ids: [auth.user.id],
      });

      this.requireQuota(auth, file.size);

      if (dto.livePhotoVideoId) {
        if (auth.sharedLink) {
          const ids = new Set([dto.livePhotoVideoId]);
          const [assetIds1, assetIds2] = await Promise.all([
            this.accessRepository.asset.checkSharedLinkAccess(auth.sharedLink.id, ids),
            this.accessRepository.asset.checkOwnerAccess(auth.user.id, ids, false),
          ]);

          if (!assetIds1.intersection(assetIds2).has(dto.livePhotoVideoId)) {
            throw new BadRequestException(`Not found or no ${Permission.AssetUpdate} permission`);
          }
        } else {
          await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [dto.livePhotoVideoId] });
        }
        await onBeforeLink(
          { asset: this.assetRepository, event: this.eventRepository },
          {
            userId: auth.user.id,
            livePhotoVideoId: dto.livePhotoVideoId,
            isHidden: (assetId) => BaseService.create(LockService, this).isOwnAssetHiddenForWrite(auth, assetId),
          },
        );
      }

      asset = await this.assetRepository.create({
        ownerId: auth.user.id,
        libraryId: null,

        checksum: file.checksum,
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
        originalPath: file.originalPath,

        fileCreatedAt: dto.fileCreatedAt,
        fileModifiedAt: dto.fileModifiedAt,
        localDateTime: dto.fileCreatedAt,

        type: mimeTypes.assetType(file.originalPath),
        isFavorite: dto.isFavorite,
        duration: dto.duration || null,
        visibility: dto.visibility ?? AssetVisibility.Timeline,
        livePhotoVideoId: dto.livePhotoVideoId,
        originalFileName: dto.filename || file.originalName,
      });

      if (dto.metadata?.length) {
        await this.assetRepository.upsertMetadata(asset.id, dto.metadata);
      }

      if (sidecarFile) {
        await this.assetRepository.upsertFile({
          assetId: asset.id,
          path: sidecarFile.originalPath,
          type: AssetFileType.Sidecar,
        });
        await this.storageRepository.utimes(sidecarFile.originalPath, new Date(), new Date(dto.fileModifiedAt));
      }
      await this.storageRepository.utimes(file.originalPath, new Date(), new Date(dto.fileModifiedAt));
      await this.assetRepository.upsertExif({
        exif: { assetId: asset.id, fileSizeInByte: file.size },
        lockedPropertiesBehavior: 'override',
      });

      await this.jobRepository.queue({ name: JobName.AssetExtractMetadata, data: { id: asset.id, source: 'upload' } });

      if (auth.sharedLink) {
        await this.addToSharedLink(auth.sharedLink, asset.id);
      }

      await this.eventRepository.emit('AssetCreate', { asset, file });

      return { id: asset.id, status: AssetMediaStatus.CREATED };
    } catch (error: any) {
      // clean up files
      await this.jobRepository.queue({
        name: JobName.FileDelete,
        data: { files: [file.originalPath, sidecarFile?.originalPath] },
      });

      // handle duplicates with a success response
      if (isAssetChecksumConstraint(error)) {
        const duplicateId = await this.assetRepository.getUploadAssetIdByChecksum(auth.user.id, file.checksum);
        if (!duplicateId) {
          this.logger.error(`Error locating duplicate for checksum constraint`);
          throw new InternalServerErrorException();
        }

        const hiddenDuplicate = await this.getHiddenDuplicate(auth, duplicateId);
        if (hiddenDuplicate === 'ungranted') {
          // Fork (7A.8a, R49): neither add the hidden asset to a link nor name it. Reply exactly like a fresh upload
          // (same keys, same order - the body is not schema-serialized) with an id that is never persisted - the
          // result for "no duplicate exists" (ruling R32), so the response is no existence or lock-state oracle for
          // the link holder or for an ordinary session of the owner.
          this.logger.debug(`Duplicate asset upload rejected: existing asset is hidden for the uploader`);
          return { id: this.cryptoRepository.randomUUID(), status: AssetMediaStatus.CREATED };
        }

        // Fork (R36-5): a hidden duplicate the link already grants is named (that reveals nothing new) but never
        // re-filed through the link - adding a membership is a mutation on hidden content (§15.2).
        if (auth.sharedLink && hiddenDuplicate === 'visible') {
          await this.addToSharedLink(auth.sharedLink, duplicateId);
        }

        this.logger.debug(`Duplicate asset upload rejected: existing asset ${duplicateId}`);
        return { status: AssetMediaStatus.DUPLICATE, id: duplicateId };
      }

      this.logger.error(`Error uploading file ${error}`, error?.stack);

      // clean up the asset row if one was created. Fork (R66, R68): judged like any deletion - a hidden smart filter
      // can already match the row - so its audit row carries the partner verdict. A failing judgement never masks the
      // upload error: the row is then removed as hidden (fail closed).
      if (asset) {
        let ownerHidden = true;
        try {
          ownerHidden = await BaseService.create(LockService, this).isAssetHiddenForOwnerDeletion(auth.user.id, asset);
        } catch (probeError: any) {
          this.logger.error(`Error judging the failed upload's clean-up, removing it as hidden: ${probeError}`);
        }
        await this.assetRepository.remove({ id: asset.id }, { ownerHidden });
      }

      throw error;
    }
  }

  async downloadOriginal(auth: AuthDto, id: string, dto: AssetDownloadOriginalDto): Promise<ImmichFileResponse> {
    await this.requireAccess({ auth, permission: Permission.AssetDownload, ids: [id] });

    if (auth.sharedLink) {
      dto.edited = true;
    }

    const { originalPath, originalFileName, editedPath } = await this.assetRepository.getForOriginal(
      id,
      dto.edited ?? false,
    );

    const path = editedPath ?? originalPath!;

    return new ImmichFileResponse({
      path,
      fileName: getFileNameWithoutExtension(originalFileName) + getFilenameExtension(path),
      contentType: mimeTypes.lookup(path),
      // Fork (R50): asset bytes are revalidated on every use, after the access check, never served from cache
      cacheControl: CacheControl.PrivateWithoutCache,
    });
  }

  async viewThumbnail(
    auth: AuthDto,
    id: string,
    dto: AssetMediaOptionsDto,
  ): Promise<ImmichFileResponse | AssetMediaRedirectResponse> {
    await this.requireAccess({ auth, permission: Permission.AssetView, ids: [id] });

    if (dto.size === AssetMediaSize.Original) {
      throw new BadRequestException('May not request original file');
    }

    if (auth.sharedLink) {
      dto.edited = true;
    }

    const size = (dto.size ?? AssetMediaSize.THUMBNAIL) as unknown as AssetFileType;
    const { originalPath, originalFileName, path } = await this.assetRepository.getForThumbnail(
      id,
      size,
      dto.edited ?? false,
    );

    if (size === AssetFileType.FullSize && mimeTypes.isWebSupportedImage(originalPath) && !dto.edited) {
      // use original file for web supported images
      return { targetSize: 'original' };
    }

    if (dto.size === AssetMediaSize.FULLSIZE && !path) {
      // downgrade to preview if fullsize is not available.
      // e.g. disabled or not yet (re)generated
      return { targetSize: AssetMediaSize.PREVIEW };
    }

    if (!path) {
      throw new NotFoundException('Asset media not found');
    }

    const fileNameBase =
      auth.sharedLink && !auth.sharedLink.showExif ? id : getFileNameWithoutExtension(originalFileName);
    const fileName = `${fileNameBase}_${size}${getFilenameExtension(path)}`;

    return new ImmichFileResponse({
      fileName,
      path,
      contentType: mimeTypes.lookup(path),
      // Fork (R50): asset bytes are revalidated on every use, after the access check, never served from cache
      cacheControl: CacheControl.PrivateWithoutCache,
    });
  }

  async playbackVideo(auth: AuthDto, id: string): Promise<ImmichFileResponse> {
    await this.requireAccess({ auth, permission: Permission.AssetView, ids: [id] });

    const asset = await this.assetRepository.getForVideo(id);

    if (!asset) {
      throw new NotFoundException('Asset not found or asset is not a video');
    }

    const filepath = asset.encodedVideoPath || asset.originalPath;

    return new ImmichFileResponse({
      path: filepath,
      contentType: mimeTypes.lookup(filepath),
      // Fork (R50): asset bytes are revalidated on every use, after the access check, never served from cache
      cacheControl: CacheControl.PrivateWithoutCache,
    });
  }

  async bulkUploadCheck(auth: AuthDto, dto: AssetBulkUploadCheckDto): Promise<AssetBulkUploadCheckResponseDto> {
    const checksums: Buffer[] = dto.assets.map((asset) => fromChecksum(asset.checksum));
    const results = await this.assetRepository.getByChecksums(auth.user.id, checksums);
    // Fork (R49): an asset hidden for an ordinary session is reported like a brand-new checksum (accept, no id, no
    // trash state); a visible asset with the same checksum (e.g. in an external library) is still reported.
    const hidden = await this.getOwnHiddenDuplicateIds(
      auth,
      results.map(({ id }) => id),
    );
    const checksumMap: Record<string, { id: string; isTrashed: boolean }> = {};

    for (const { id, deletedAt, checksum } of results) {
      if (hidden.has(id)) {
        continue;
      }
      checksumMap[checksum.toString('hex')] = { id, isTrashed: !!deletedAt };
    }

    return {
      results: dto.assets.map(({ id, checksum }) => {
        const duplicate = checksumMap[fromChecksum(checksum).toString('hex')];
        if (duplicate) {
          return {
            id,
            action: AssetUploadAction.REJECT,
            reason: AssetRejectReason.DUPLICATE,
            assetId: duplicate.id,
            isTrashed: duplicate.isTrashed,
          };
        }

        return {
          id,
          action: AssetUploadAction.ACCEPT,
        };
      }),
    };
  }

  /**
   * Fork (7A.8a, R36-5, R49): how an upload's checksum duplicate relates to the locks that govern the uploader -
   * `visible` (not hidden), `granted` (shared link only: hidden for the link owner but already reachable through the
   * link, e.g. an album link to the locked album itself, so naming it reveals nothing new) or `ungranted` (hidden and
   * not reachable). An ordinary session is judged by the owner's direct-access rule: hidden by the owner's own locks
   * unless elevated, never revealed (ruling R49).
   */
  private async getHiddenDuplicate(auth: AuthDto, assetId: string): Promise<'visible' | 'granted' | 'ungranted'> {
    if (!auth.sharedLink) {
      const hidden = await this.getOwnHiddenDuplicateIds(auth, [assetId]);
      return hidden.has(assetId) ? 'ungranted' : 'visible';
    }
    if (!(await BaseService.create(LockService, this).isAssetHiddenForSharedLinkOwner(auth, assetId))) {
      return 'visible';
    }
    const granted = await this.checkAccess({ auth, permission: Permission.AssetRead, ids: [assetId] });
    return granted.has(assetId) ? 'granted' : 'ungranted';
  }

  /** Fork (R49): the subset of an ordinary session's checksum matches hidden for it (empty when elevated). */
  private getOwnHiddenDuplicateIds(auth: AuthDto, assetIds: string[]): Promise<Set<string>> {
    if (auth.sharedLink || auth.session?.hasElevatedPermission || assetIds.length === 0) {
      return Promise.resolve(new Set());
    }
    return BaseService.create(LockService, this).getOwnHiddenAssetIdsForUpload(auth, assetIds);
  }

  private async addToSharedLink(sharedLink: AuthSharedLink, assetId: string) {
    if (!sharedLink.albumId) {
      await this.sharedLinkRepository.addAssets(sharedLink.id, [assetId]);
      return;
    }

    const album = await this.albumRepository.getById(sharedLink.albumId, { withAssets: false });
    // Fork (R36-5): a smart album's membership is its filter; an upload through its link files nothing into it.
    if (!album || album.kind === AlbumKind.Smart) {
      return;
    }

    await this.albumRepository.addAssetIds(album.id, [assetId]);
    const userIds = album.albumUsers.map(({ user }) => user.id);
    await this.eventRepository.emit('AlbumUpdate', {
      id: album.id,
      userIds,
      recipientIds: userIds,
    });
  }

  private requireQuota(auth: AuthDto, size: number) {
    if (auth.user.quotaSizeInBytes !== null && auth.user.quotaSizeInBytes < auth.user.quotaUsageInBytes + size) {
      throw new BadRequestException('Quota has been exceeded!');
    }
  }
}
