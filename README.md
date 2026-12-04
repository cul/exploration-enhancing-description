# Exploration Project: "Enhancing Description"

This is a project where we manage configurations and scripts related to our "Enhancing Description" exploration project.

An AWS Step Functions state machine processes batches of PDFs uploaded to the S3 bucket. For each PDF, an LLM (on Amazon Bedrock) generates a MARC record (`.marcxml`), then a second request has another LLM assess that record against our rubrics (`-assessment.md`).

# Running a batch

## Step 1: Upload the batch files (do NOT upload `description-config.json` yet)

Create a new folder anywhere in the bucket (you choose the name) and upload:

- `avery-indexing-manual.md` – the Avery Indexing Manual, describing the rules for analyzing PDFs and generating MARC records.
- `rubrics.md` – the rubric describing the possible ratings: Fail, Poor, Good, Excellent.
- `input/` – a subfolder containing one or more `.pdf` files. One MARC file and one assessment file are generated per PDF. Only PDFs directly inside `input/` are processed (not nested subfolders).

## Step 2: Upload `description-config.json` to the same folder

This file is the "starting gun." Uploading it starts processing, so all other files must already be in place. Template:

```json
{
  "marc_record_creation_model": "us.anthropic.claude-sonnet-5-5",
  "marc_record_creation_retries": 1,
  "marc_record_assessment_model": "us.anthropic.claude-opus-5-5"
}
```

Required fields:

- `marc_record_creation_model` – the Bedrock model used to generate each MARCXML file.
- `marc_record_assessment_model` – the Bedrock model used for assessment.

Optional fields:

- `marc_record_creation_retries` – how many times Claude retries after an attempt that didn't produce valid MARCXML. Must be a whole number of 0 or more. Default: `1`.

Supported models (for either field):

- `us.anthropic.claude-sonnet-5-5`
- `us.anthropic.claude-opus-5-5`

Only a file named exactly `description-config.json` starts a batch. Re-uploading it to the same folder runs the batch again and overwrites its outputs.

## Step 3 (automated): What the state machine does

Uploading `description-config.json` sends an S3 event to EventBridge, which starts an execution of the `BatchStateMachine` Step Functions state machine. It runs three Lambda functions (all in `src/index.mjs`):

```
description-config.json uploaded ──► EventBridge rule
        ▼
PrepareBatch ──(invalid batch)──────────────────────┐
        ▼                                           │
ProcessPdfs (Map: one ProcessPdf Lambda per PDF,    │
             up to 3 at a time)                     │
        ▼                                           ▼
FinalizeBatch  ◄────────────────────────────────────┘
```

![step-function-diagram](step-function-diagram.png)

1. **PrepareBatch** checks that `avery-indexing-manual.md`, `rubrics.md`, and at least one `input/*.pdf` exist, and that `description-config.json` is valid. If anything is wrong, it records every problem and the state machine skips straight to FinalizeBatch without calling any model.
2. **ProcessPdf** runs once per PDF, up to 3 at the same time. Each run has its own 15-minute Lambda limit.
   - Sends the manual, the rubrics, and the PDF to `marc_record_creation_model` and validates the returned MARCXML. If the MARCXML is invalid, it retries up to `marc_record_creation_retries` times, re-sending the conversation along with the validation error.
   - Saves a valid record to `output/<pdf file name>.marcxml`. If every attempt is invalid, it records the error and skips the assessment for that PDF.
   - Sends the manual, the rubrics, the PDF, and the `.marcxml` file to `marc_record_assessment_model`, and saves the Markdown reply to `output/<pdf file name>-assessment.md`.
   - Each request is isolated: no system prompt, and no context from other PDFs or steps.
   - Errors and token counts are returned to the state machine, not written to S3. A failure with one PDF, including a Lambda timeout, never stops the others.
3. **FinalizeBatch** runs once, after every PDF is done, and writes the batch results:
   - `result.txt` – always written. Contains `Success` or `Errors encountered - see errors.txt for details`, plus input/output token totals (overall and per model). Token counts include failed attempts.
   - `errors.txt` – written only if any errors were recorded.

To raise or lower how many PDFs run at once, change `MaxConcurrency` in `template.yaml` and redeploy. Higher is faster, but uses up Bedrock's per-minute token quota faster.

Example batch folder after a run:

```
my-batch/
├── avery-indexing-manual.md
├── rubrics.md
├── description-config.json
├── input/
│   └── article-1.pdf
├── output/
│   ├── article-1.pdf.marcxml
│   └── article-1.pdf-assessment.md
├── result.txt
└── errors.txt        (only if there were errors)
```

## Watching a batch

In the AWS console, open **Step Functions → State machines → BatchStateMachine…** to see each batch as an execution. The graph shows which step is running or failed. In the ProcessPdfs step you can open each PDF's run to see its input, output, and errors.

**Limits:** a batch as a whole has no time limit, but each PDF must finish within 15 minutes. A PDF that runs out of time is recorded in `errors.txt`. Tokens it used before the timeout are not included in `result.txt`. Failed batches are not retried automatically; rerun one by uploading `description-config.json` again.

# Deploying with SAM

This project uses the AWS Serverless Application Model (SAM) for deployment.

`sam` is the command-line tool for the AWS Serverless Application Model (SAM), a free, open-source framework from AWS for building and deploying serverless applications like this one.

The SAM configuration lives in our template.yaml file. SAM templates are an extension of AWS CloudFormation, AWS's infrastructure-as-code service. This template declares everything our pipeline needs (the S3 bucket, the three Lambda functions, the Step Functions state machine, the EventBridge trigger, and their permissions). A plain CloudFormation script that accomplishes the same thing would be more complicated.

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

**Note for stacks deployed before the batch workflow:** the `GeneratorModelId`, `AssessorModelId`, and `RubricPrefix` parameters were removed (models are now set per batch in `description-config.json`). If your `samconfig.toml` still lists them in `parameter_overrides`, delete them, or the deploy may fail with an error that those parameters don't exist in the template.

Sam, which uses cloud formation behind the scenes, will preserve unchanged resources and only modify those that need to be updated. In most cases for this project, the resources that will be modified are the three Lambda functions that run the JavaScript code.

**Note for stacks deployed before the Step Functions version:** the first deploy of this version removes the old single Lambda function (`MarcPipelineFunction`) and its SQS failure queue, switches the bucket's notifications from a direct Lambda trigger to EventBridge, and creates the three new Lambda functions, the state machine, and an EventBridge rule. The bucket and its contents are kept. If the deployer role's IAM permissions are restricted, it now also needs to manage the state machine (`<stack name>-batch`), the EventBridge rule (`<stack name>-config-uploaded`), and pass roles to `states.amazonaws.com` and `events.amazonaws.com`. Both names are set in `template.yaml` so the permissions can be scoped to `arn:aws:states:<region>:<account>:stateMachine:<stack name>-*` and `arn:aws:events:<region>:<account>:rule/<stack name>-*`.
