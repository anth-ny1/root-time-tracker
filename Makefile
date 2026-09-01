# Root Timer — run, test and deploy.
#
# The site itself has no build step: it is the files in this directory, served
# as they are. Deployment is an AWS CDK stack in infra/ that uploads them into
# the existing roottimer.com bucket. The targets below are thin wrappers, so
# the everyday commands stay one word.
#
#   make serve      run it locally, reachable from a phone on the same Wi-Fi
#   make test       the engine test suite
#   make install    install the CDK toolchain (once, and after a version bump)
#   make check      confirm AWS credentials and the bucket are reachable
#   make synth      build the CloudFormation template; uploads nothing
#   make diff       show what a deploy would change
#   make deploy     upload the site to the bucket
#   make bootstrap  one-time CDK bootstrap for this account and region
#
# Options, on any target:
#   make deploy PROFILE=home REGION=us-east-1
#   make deploy DISTRIBUTION_ID=E123ABC     # if the bucket is behind CloudFront
#   make deploy PRUNE=false                 # leave stray bucket objects alone

BUCKET          ?= roottimer.com
# Only needed if the bucket sits behind CloudFront. Without it no invalidation
# is attempted, which is correct for plain S3 website hosting.
DISTRIBUTION_ID ?=
# Delete objects from the bucket that are no longer in this repo.
PRUNE           ?= true
PROFILE         ?=
REGION          ?=
PORT            ?= 8000

AWS   ?= aws
INFRA := infra
CDK   := npx cdk

AWSFLAGS := $(if $(PROFILE),--profile $(PROFILE),) $(if $(REGION),--region $(REGION),)

# The CDK CLI takes the account from --profile and the region from the
# environment, so REGION is exported rather than passed as a flag.
ENVPREFIX := $(if $(REGION),AWS_REGION=$(REGION) AWS_DEFAULT_REGION=$(REGION),)
CDKFLAGS  := $(if $(PROFILE),--profile $(PROFILE),)
CONTEXT   := -c bucketName=$(BUCKET) -c prune=$(PRUNE) \
             $(if $(DISTRIBUTION_ID),-c distributionId=$(DISTRIBUTION_ID),)

# Every cdk invocation runs from infra/, where cdk.json lives.
CDKRUN = cd $(INFRA) && $(ENVPREFIX) $(CDK)

.DEFAULT_GOAL := help
.PHONY: help serve test install check synth diff deploy bootstrap

help:
	@grep -E '^#   make|^#   ' $(MAKEFILE_LIST) | sed -n '/make /s/^#   /  /p'

serve:
	@echo "Serving on http://localhost:$(PORT)"
	@ip=$$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null); \
	  if [ -n "$$ip" ]; then echo "On your phone (same Wi-Fi): http://$$ip:$(PORT)"; fi
	@python3 -m http.server $(PORT)

test:
	@node --test tests/index.js

# aws-cdk-lib is large; this takes a minute the first time and is then cached.
install:
	@cd $(INFRA) && npm install

$(INFRA)/node_modules:
	@$(MAKE) --no-print-directory install

# Preflight that needs no CDK at all: are the credentials real, and can they
# see the bucket? Worth running before a first deploy from a new machine.
check:
	@command -v $(AWS) >/dev/null 2>&1 || { \
	  echo "aws CLI not found. Install it: brew install awscli"; exit 1; }
	@$(AWS) $(AWSFLAGS) sts get-caller-identity >/dev/null 2>&1 || { \
	  echo "AWS credentials are not working. Try: aws configure$(if $(PROFILE), --profile $(PROFILE),)"; exit 1; }
	@$(AWS) $(AWSFLAGS) s3 ls s3://$(BUCKET) >/dev/null 2>&1 || { \
	  echo "Cannot read s3://$(BUCKET). Check the bucket name and your permissions."; exit 1; }
	@echo "OK — credentials work and s3://$(BUCKET) is reachable."
	@# A DISTRIBUTION_ID these credentials cannot see fails INSIDE the deploy, at
	@# the very last step, and rolls the whole stack back. Two seconds here saves
	@# a five-minute rollback, so this is a hard gate rather than a warning.
	@if [ -n "$(DISTRIBUTION_ID)" ]; then \
	  aliases=$$($(AWS) $(AWSFLAGS) cloudfront get-distribution --id $(DISTRIBUTION_ID) \
	    --query 'Distribution.DistributionConfig.Aliases.Items' --output text 2>/dev/null) || { \
	    echo ""; \
	    echo "CloudFront distribution '$(DISTRIBUTION_ID)' is not visible to these credentials."; \
	    echo "Deploying with it would fail at the last step and roll the stack back."; \
	    echo ""; \
	    echo "See what this account actually has:"; \
	    echo "  aws $(AWSFLAGS) cloudfront list-distributions \\"; \
	    echo "    --query \"DistributionList.Items[].{Id:Id,Aliases:Aliases.Items}\" --output table"; \
	    echo ""; \
	    echo "If that lists nothing, the CDN in front of $(BUCKET) is not yours to invalidate"; \
	    echo "(Amplify and friends own theirs). Deploy without DISTRIBUTION_ID."; \
	    exit 1; }; \
	  echo "OK — CloudFront $(DISTRIBUTION_ID) is reachable, serving: $$aliases"; \
	fi

synth: $(INFRA)/node_modules
	@$(CDKRUN) synth $(CDKFLAGS) $(CONTEXT)

# Reads the deployed stack and reports the delta. Safe: touches nothing.
diff: check $(INFRA)/node_modules
	@$(CDKRUN) diff $(CDKFLAGS) $(CONTEXT)

# CDK needs a staging bucket in the account before its first deploy there.
bootstrap: $(INFRA)/node_modules
	@$(CDKRUN) bootstrap $(CDKFLAGS)

deploy: check $(INFRA)/node_modules
	@$(CDKRUN) deploy $(CDKFLAGS) $(CONTEXT)
	@echo "Deployed to https://$(BUCKET)"

get-distribution: 
	@aws cloudfront list-distributions \
	--query "DistributionList.Items[?Aliases.Items[?@=='roottimer.com']].[Id,DomainName]" \
	--output text