/**
 * @file The Root Timer deployment stack.
 *
 * Scope: deployment ONLY. The `roottimer.com` bucket already exists and is
 * already wired up to the domain; this stack imports it by name and never
 * declares it, so nothing CDK does here can rename, replace, reconfigure or
 * delete the hosting. The only resources this stack owns are the deployment
 * lambda CDK creates for us and the staged copies of the site files.
 *
 * The site is a static bundle with no build step, so "deploy" means: copy the
 * files the browser actually asks for into the bucket, with the right cache
 * headers, in the right order.
 */

import * as path from 'node:path';
import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';

export interface RootTimerSiteStackProps extends StackProps {
  /** Name of the existing bucket serving the site. Imported, never created. */
  readonly bucketName: string;
  /**
   * CloudFront distribution in front of the bucket, if there is one. Leave
   * unset for plain S3 website hosting — then no invalidation is attempted,
   * which is correct, because there is no edge cache to invalidate.
   */
  readonly distributionId?: string;
  /**
   * Delete objects in the bucket that are no longer in the repo. On by
   * default so a renamed asset does not leave its old copy behind forever.
   * Turn it off (`-c prune=false`) if anything else writes into this bucket.
   */
  readonly prune: boolean;
}

/** The repo root: two levels up from `infra/lib`. */
const SITE_ROOT = path.join(__dirname, '..', '..');

/**
 * Repo contents the browser never asks for. Excluded at *staging* time, so
 * they are never even copied into `cdk.out`, let alone uploaded. `infra` is on
 * the list for the obvious reason that this directory lives inside the site it
 * deploys and would otherwise stage itself.
 */
const NOT_PART_OF_THE_SITE = [
  '.git',
  '.git/**',
  '.gitignore',
  '.DS_Store',
  '**/.DS_Store',
  '.shots',
  '.shots/**',
  'infra',
  'infra/**',
  'docs',
  'docs/**',
  'tests',
  'tests/**',
  'node_modules',
  '**/node_modules/**',
  'Makefile',
  'README.md',
  'package.json',
  'package-lock.json',
  // A record of how the head badges were cropped out of the full portraits.
  // Useful to keep in the repo, never fetched by the running site.
  'art/factions/head/crops.json',
];

/**
 * Everything whose filename never changes when its contents do. These must be
 * revalidated on every visit or a deploy would simply not reach anyone still
 * holding a cached copy.
 */
const REVALIDATED = ['index.html', '*.css', '*.js', '*.webmanifest'];

/** The revalidated files that S3 already types correctly. */
const HTML_AND_CODE = ['index.html', '*.css', '*.js'];

/** Typed by hand below — see the `Webmanifest` deployment. */
const WEBMANIFEST = ['*.webmanifest'];

/** Art and fonts change only when their filename does, so cache them hard. */
const IMMUTABLE = [s3deploy.CacheControl.fromString('public, max-age=31536000, immutable')];

/** Ask every time; serve from cache only after the server says it is still good. */
const REVALIDATE = [s3deploy.CacheControl.noCache(), s3deploy.CacheControl.mustRevalidate()];

export class RootTimerSiteStack extends Stack {
  constructor(scope: Construct, id: string, props: RootTimerSiteStackProps) {
    super(scope, id, props);

    // fromBucketName, not a Bucket: the bucket is Anthony's, it predates this
    // stack, and CDK has no business owning its lifecycle. All the stack gets
    // is a handle to write into.
    const bucket = s3.Bucket.fromBucketName(this, 'SiteBucket', props.bucketName);

    const distribution = props.distributionId
      ? cloudfront.Distribution.fromDistributionAttributes(this, 'SiteDistribution', {
          distributionId: props.distributionId,
          // Only ever used for `distribution.domainName`, which nothing here
          // reads; the invalidation call needs the id alone.
          domainName: `${props.bucketName}.s3.amazonaws.com`,
        })
      : undefined;

    // One staged copy of the site, shared by all three deployments, so the
    // bundle is hashed and uploaded to the CDK assets bucket exactly once.
    const site = s3deploy.Source.asset(SITE_ROOT, { exclude: NOT_PART_OF_THE_SITE });

    // Pass 1 — art, fonts, icons. This is the pass that prunes: it sees the
    // whole bucket minus the entry points, so a deleted asset is deleted for
    // real, while `exclude` keeps `--delete` from touching the HTML/CSS/JS
    // that pass 2 owns.
    const assets = new s3deploy.BucketDeployment(this, 'Assets', {
      destinationBucket: bucket,
      sources: [site],
      exclude: REVALIDATED,
      cacheControl: IMMUTABLE,
      prune: props.prune,
      // The bucket's contents outlive this stack. Destroying the stack should
      // never take the live site down with it.
      retainOnDelete: true,
      memoryLimit: 512,
    });

    // Pass 2 — the entry points, uploaded only once every asset they reference
    // has landed. A visitor loading the page mid-deploy therefore gets old
    // HTML with old assets, never new HTML pointing at files that do not exist
    // yet. `prune` is off here because pass 1 already swept the bucket.
    const entryPoints = new s3deploy.BucketDeployment(this, 'EntryPoints', {
      destinationBucket: bucket,
      sources: [site],
      exclude: ['*'],
      include: HTML_AND_CODE,
      cacheControl: REVALIDATE,
      prune: false,
      retainOnDelete: true,
    });
    entryPoints.node.addDependency(assets);

    // Pass 3 — the web manifest, alone, because `contentType` applies to every
    // file in a deployment and this is the one file S3 guesses wrong about.
    // The wrong type is enough to stop iOS treating the site as installable.
    const webmanifest = new s3deploy.BucketDeployment(this, 'Webmanifest', {
      destinationBucket: bucket,
      sources: [site],
      exclude: ['*'],
      include: WEBMANIFEST,
      contentType: 'application/manifest+json',
      cacheControl: REVALIDATE,
      prune: false,
      retainOnDelete: true,
      // Last write wins, and the edge cache is cleared once, at the very end,
      // when every object in the bucket is already the new one.
      distribution,
      distributionPaths: distribution ? ['/*'] : undefined,
    });
    webmanifest.node.addDependency(entryPoints);

    new CfnOutput(this, 'BucketName', {
      value: props.bucketName,
      description: 'Existing bucket the site was uploaded into (imported, not managed).',
    });
    new CfnOutput(this, 'SiteUrl', {
      value: `https://${props.bucketName}`,
      description: 'Where the site is served.',
    });
    new CfnOutput(this, 'Pruning', {
      value: String(props.prune),
      description: 'Whether objects missing from the repo are deleted from the bucket.',
    });
  }
}
