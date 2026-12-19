import { mapAsset } from 'src/dtos/asset-response.dto.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { AuthFactory } from 'test/factories/auth.factory.js';
import { getForAsset } from 'test/mappers.js';

// GHSA-gjj9-fvfp-jw63: "Show metadata" off must hold on every endpoint that maps assets for a shared link,
// POST /search/metadata included, so mapAsset applies it from the caller's auth.
describe(mapAsset.name, () => {
  const asset = () =>
    getForAsset(
      AssetFactory.from()
        .owner()
        .exif({ city: 'Somewhere', latitude: 51.5, longitude: -0.1 })
        .face({}, (face) => face.person())
        .build(),
    );

  it('strips metadata for a shared link without "Show metadata"', () => {
    const auth = AuthFactory.from().sharedLink({ showExif: false }).build();

    const result = mapAsset(asset(), { auth });

    expect(result).toMatchObject({ hasMetadata: false });
    expect(result).not.toHaveProperty('exifInfo');
    expect(result).not.toHaveProperty('people');
    expect(result).not.toHaveProperty('owner');
  });

  it('keeps metadata but never owner or people for a shared link with "Show metadata"', () => {
    const auth = AuthFactory.from().sharedLink({ showExif: true }).build();

    const result = mapAsset(asset(), { auth });

    expect(result).toMatchObject({ hasMetadata: true, people: [], owner: undefined });
    expect(result.exifInfo).toMatchObject({ city: 'Somewhere' });
  });

  it('leaves a logged-in user untouched', () => {
    const auth = AuthFactory.create();

    const result = mapAsset(asset(), { auth });

    expect(result).toMatchObject({ hasMetadata: true });
    expect(result.owner).toBeDefined();
    expect(result.people?.length).toBe(1);
  });
});
