#!/usr/bin/env node
/**
 * @file CDK entry point.
 *
 * Everything configurable is context, so nothing has to be edited to deploy
 * somewhere else:
 *
 *   npx cdk deploy
 *   npx cdk deploy -c bucketName=staging.roottimer.com
 *   npx cdk deploy -c distributionId=E123ABC     # if it sits behind CloudFront
 *   npx cdk deploy -c prune=false                # leave stray objects alone
 */

import * as cdk from 'aws-cdk-lib';
import { RootTimerSiteStack } from '../lib/root-timer-site-stack';

const app = new cdk.App();

const bucketName = (app.node.tryGetContext('bucketName') as string) || 'roottimer.com';
const distributionId = (app.node.tryGetContext('distributionId') as string) || undefined;
// Context arrives as a string on the CLI and a boolean from cdk.json; only an
// explicit "false" turns pruning off.
const prune = String(app.node.tryGetContext('prune') ?? 'true') !== 'false';

new RootTimerSiteStack(app, 'RootTimerSite', {
  bucketName,
  distributionId,
  prune,
  description: 'Uploads the Root Timer static site into the existing site bucket.',
  // Resolved from the ambient credentials, so the stack lands in whichever
  // account and region the profile points at — and, importantly, the region
  // the bucket actually lives in.
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
