# Exploration Project: "Enhancing Description"

This is a project where we manage configurations and scripts related to our "Enhancing Description" exploration project.

When an object is uploaded to the S3 bucket, a Lambda function sends it to Claude (on Amazon Bedrock) to generate a MARC record (`<name>.marcxml`), then has Claude grade that record against the rubrics and saves the result (`<name>-assessment.txt`) next to it.

Supported upload types: `.jpg`, `.jpeg`, `.png`, `.tif`, `.tiff`, and `.pdf`. Images are normalized to JPEG before being sent to Claude; PDFs are base64-encoded and sent as-is.

# Deploying with SAM

This project uses the AWS Serverless Application Model (SAM) for deployment.

`sam` is the command-line tool for the AWS Serverless Application Model (SAM), a free, open-source framework from AWS for building and deploying serverless applications like this one.

The SAM configuration lives in our template.yaml file. SAM templates are an extension of AWS CloudFormation, AWS's infrastructure-as-code service. This template declares everything our pipeline needs (the S3 bucket, the Lambda function, its permissions, the S3 triggers, and the failure queue). A plain CloudFormation script that accomplishes the same thing would be more complicated.

You can install SAM with Homebrew:

`brew install aws-sam-cli`

Once you have SAM installed, you can run the commands described below.

## Build the project

This requires you to have Docker installed locally. Install Docker (if you don't have it already), start Docker, and then run the following command:

`sam build --use-container`

## After building, deploy the project

The command below will run an interactive deployment process, prompting for the bucket name and other template.yaml parameters that you want to apply to your setup.

`sam deploy --guided`

NOTE: This is not the exact command that you will use! More arguments are needed. Read on!

When you run this, you'll be prompted for some values. Here are some example values that you could use (and any blank values use the default values shown in brackets):

```
Stack Name [sam-app]: culai-avery-index-desc
AWS Region [us-east-1]:
Parameter BucketName []: culai-avery-index-desc
Parameter GeneratorModelId []: us.anthropic.claude-sonnet-5-5
Parameter AssessorModelId []: us.anthropic.claude-opus-5-5
Parameter RubricPrefix [rubrics/]:
#Shows you resources changes to be deployed and require a 'Y' to initiate deploy
Confirm changes before deploy [y/N]:
#SAM needs permission to be able to create roles to connect to the resources in your template
Allow SAM CLI IAM role creation [Y/n]:
#Preserves the state of previously provisioned resources when an operation fails
Disable rollback [y/N]: N
Save arguments to configuration file [Y/n]: Y
SAM configuration file [samconfig.toml]:
SAM configuration environment [default]:
```

In case above where you see something like "[y/N]", this means that options include "y" or "n". Whichever letter is capitalized is the default value you would get if you don't enter a value.

**Important:** Make sure your stack name (from the Stack Name interactive field) is not too long. From testing, it seems like 26 characters is as high as we want to go. Any longer and it will get truncated, and if you have a highly restrictive set of IAM permissions defined you'll run into issues where your truncated name doesn't match your IAM permission rules. Imagine an IAM permission that grants this process access to operations on a stack called "the-greatest-stack-in-the-world". If that name gets automatically truncated and your stack ends up being called "the-greatest-stack-in-the-", then the truncated stack name won't match your IAM rules and you'll get tons of permission denied errors.

**Also important:** We are delegating permission assignment to an AWS role, so you'll need to run deployment using a profile that assumes the correct role. So a real deployment operation command will look something like this:

`sam deploy --profile culai-avery-index-desc-deployer-role --guided`

This assumes that you have a local ~/.aws/config that contains entries like this:

```
# Your main profile, named "someuser".
# Note: "someuser" is a placeholder for your actual main profile name.
[profile someuser]
region = us-east-1
output = json

# Your profile where you assume a role that's allowed to deploy the culai-avery-index-desc stack
# Note: "000000000000" is a placeholder for your actual account ID.
[profile culai-avery-index-desc-deployer-role]
role_arn = arn:aws:iam::000000000000:role/culai-avery-index-desc-deployer-role
role_session_name = cli-session
source_profile = someuser
region = us-east-1
# Note: Value below is a placeholder. You can find your actual device name by running `aws iam list-mfa-devices --user-name someuser --profile someuser`
mfa_serial = arn:aws:iam::000000000000:mfa/my-phone-where-i-set-up-2fa
```

## Deleting the deployed stack and its associated resources

To delete the deployed stack, first make sure that the S3 bucket is EMPTY! This stack will fail to delete if the bucket contains anything!

Then run:

`sam delete --profile culai-avery-index-desc-deployer-role`

## You can tail the deployed stack logs to watch for progress or errors

Assuming that your culai-avery-index-desc-deployer-role has been granted permission to view logs, you can run this command first to export your credentials to ENV variables:

`eval "$(aws configure export-credentials --profile culai-avery-index-desc-deployer-role --format env)"`

And then once those env variables are in place, you can run this right after to tail the logs of a specifically named stack:

`sam logs --stack-name culai-avery-index-desc --tail`

## Deploying Changes to an Existing Stack

You can make changes to the script files without needing to teardown the entire stack, but it requires rebuilding locally and rerunning deployment.

Steps:

1. Make your change locally in the `src/` directory and save.
2. Run the build command: `sam build --use-container`
3. Run the deploy command: `sam deploy --profile culai-avery-index-desc-deployer-role --guided`
4. Follow the prompts to complete deployment -- ideally using the same exact parameters that were supplied in early deployments to minimize changes to the stack. These should be provided in brackets if you saved the values in a `samconfig.toml` file.

Sam, which uses cloud formation behind the scenes, will preserve unchanged resources and only modify those that need to be updated. In most cases for this project, the resources that will be modified are the: DrawingsBucket where users upload images and PDFs and the lambda function that runs the javascript code.
