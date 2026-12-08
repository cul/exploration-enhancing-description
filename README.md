# Exploration Project: "Enhancing Description"

This repository manages deployment configurations and scripts for the cloud processing piece of the Columbia University Libraries "Enhancing Description" exploration project.

## Cloud processing project goals:
- Convert a local Claude Desktop process to an automated cloud process.
- Increase processing concurrency and simplify processing of large batches of PDFs.
- Implement a workflow that allows for easy swapping between cloud LLM models, with an initial focus on Claude models.
- Measure costs of cloud processing.

## High level overview of the current process:
- An AWS Step Functions state machine processes batches of PDFs uploaded to an S3 bucket.
- For each PDF:
  - An LLM on Amazon Bedrock consults an indexing manual and generates a MARC record (`.marcxml`) that describes the PDF.
  - A second LLM assesses that MARC record against a set of quality assessment rubrics (`-assessment.md`) and returns a quality tier score (Fail, Poor, Good, Excellent) and detailed explanation for the given score.

# Running a batch

## Step 1: Upload your batch of files to the bucket (but do NOT upload `description-config.json` yet!)

Create a new folder anywhere in the bucket (you choose the name) and upload:

- `avery-indexing-manual.md` – the Avery Indexing Manual, describing the rules for analyzing PDFs and generating MARC records.
- `rubrics.md` – the rubric describing the possible ratings: Fail, Poor, Good, Excellent.
- `input/` – a subfolder containing one or more `.pdf` files. One MARC file and one assessment file are generated per PDF. Only PDFs directly inside `input/` are processed (not nested subfolders).

## Step 2: Upload `description-config.json` to your batch folder in the bucket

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
- `marc_record_assessment_model` – the Bedrock model used for assessment of the generated MARCXML files.

Optional fields:

- `marc_record_creation_retries` – how many times Claude retries after an attempt that didn't produce valid MARCXML. Must be a whole number of 0 or more. Default: `1`.

Supported models (for either the marc_record_creation_model or the marc_record_assessment_model field):

- `us.anthropic.claude-haiku-5-5` (not recommended because analysis results are usually subpar)
- `us.anthropic.claude-sonnet-5-5`
- `us.anthropic.claude-opus-5-5`

Only a file named exactly `description-config.json` triggers the process. And re-uploading the `description-config.json` as a replacement for an existing `description-config.json` file in the bucket will re-trigger the process and overwrite earlier file outputs.

Note: Be careful when re-uploading a `description-config.json`, since ONLY file overwrites will occur during the next run (and file deletions will not).  Earlier files that aren't overwritten by the second run may still be present after a subsequent run (like an errors.txt file from an earlier run).  For this reason, replacing an existing `description-config.json` is not generally recommended, and is usually only done when testing or troubleshooting.

## Step 3 (automated): An AWS Step Function state machine runs and processes your batch

Uploading `description-config.json` sends an S3 event to Amazon EventBridge, which starts an execution of the `BatchStateMachine` Step Functions state machine. This state machine manages the calling of three Lambda functions (all of which have NodeJS implementations defined in the common file `src/index.mjs`):

```
description-config.json uploaded ──► EventBridge rule
        ▼
PrepareBatch ───────(invalid batch)─────────────────┐
        ▼                                           │
ProcessPdfs (Map: one ProcessPdf Lambda per PDF,    │
             up to 5 at a time)                     │
        ▼                                           ▼
FinalizeBatch  ◄────────────────────────────────────┘
```

![step-function-diagram](step-function-diagram.png)

1. **PrepareBatch** checks that `avery-indexing-manual.md`, `rubrics.md`, and at least one `input/*.pdf` file exist, and that `description-config.json` is valid. If anything is wrong, it records a list of all errors and the state machine skips straight to FinalizeBatch without calling any model.
2. **ProcessPdfs** invokes an underlying `ProcessPdf` Lambda once for every PDF inside the batch's `input` directory, processing up to 5 simultaneously.  Each `ProcessPdf` operation does the following:
   - Sends a MARCXML file generation prompt to the user-specified `marc_record_creation_model`, along with the PDF, `avery-indexing-manual.md`, and `rubrics.md` files. The returned MARCXML is syntactically validated, and if invalid the process retries up to `marc_record_creation_retries` times.  A record of all previously sent and received LLM chat messages and the latest validation error are sent as context when a retry occurs.
   - Saves a syntactically valid MARCXML record to `output/<pdf file name>.marcxml`. If a syntactically valid MARCXML record could not be generated, even after multiple retries, it records the final error and skips the assessment for that PDF.
   - Sends a MARCXML assessment prompt to the user-specified `marc_record_assessment_model`, along with the MARCXML file generated in the previous step, the original PDF, the `avery-indexing-manual.md` file, and the `rubrics.md` file. The output from the LLM, which is a Markdown response that includes a quality tier score (Fail, Poor, Good, Excellent) and detailed explanation for the given score, is saved to `output/<pdf file name>-assessment.md`.
   - Errors and token counts from previous steps are independently collected and returned to the state machine so they can be written to a final report in a later step. Each individual PDF processing operation is isolated, and shares no state or context with other PDF processing operations. Any failure (or timeout) that arises during the processing of one PDF never interrupts the processing of other PDFs.
3. **FinalizeBatch** runs once at the end, only after every individual PDF has been processed, and writes final report files to the S3 bucket:
   - `result.txt` – always written. Contains `Success` or `Errors encountered - see errors.txt for details`, plus per-model input/output token totals and costs. Also includes information about the total run time and prints out a simple table of results with the list of processed files. Attempts that result in errors can still use tokens, and those token counts are included in these totals. If a Lambda timeout occurs while LLM processing of a PDF is still in progress, token usage information for that particular PDF is unavailable and is not included in the totals.
   - `breakdown.csv` – always written.  Contains a file-by-file breakdown of token use for each PDF, including each PDF's quality tier score. Input and output tokens are listed separately for the MARC generation step and the MARC assessment step, each with an estimated cost in USD based on the model named in `description-config.json` for that step.
   - `errors.txt` – written only if any errors were recorded.

To raise or lower how many PDFs are processed simultaneously by the state machine, change `MaxConcurrency` in `template.yaml` and redeploy. Higher is faster, but uses up Bedrock's per-minute token quota faster.

Note: As of November 2026, AWS Lambda functions have a limit of 30 minutes, so each of the Lambdas described above must complete their processing during that amount of time. This is long enough for our purposes, based on the size of the PDFs that we have processed so far. If we ever need to process much larger PDFs or use models that have much higher processing times, we might split the per-PDF MARCXML generation and assessment steps into separate Lambda invocations, or look into Lambda Managed Instances that support up to 90 minutes of processing.

Example batch folder after a complete run:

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
├── breakdown.csv
└── errors.txt        (only if there were errors)
```

## Watching a batch

In the AWS console, open **Step Functions → State machines → `<stack-name>-batch`** to see each batch as an execution. The graph shows which step is running or failed. In the ProcessPdfs step you can open each PDF's run to see its input, output, and errors.

**Limits:**
- A batch as a whole has no time limit, but processing of each PDF must finish within 30 minutes (due to Lambda run duration limits). Any ProcessPdf operation that does not complete within the allowed time is recorded in `errors.txt`.
- If a Lambda timeout occurs while LLM processing of a PDF is still in progress, token usage information for that particular PDF is unavailable and is not included in the `result.txt` totals.
- Failed batches are not retried automatically. To retry processing for a batch, you need to re-upload `description-config.json`, replacing the existing `description-config.json` in the bucket batch directory.  Before you do this, it is recommended that you delete any files generated by the previous run (like `result.txt`, `errors.txt`, and anything inside the `output` directory), to avoid accidentally having first-run files mixed with your second run files.

# Deploying with SAM

This project uses AWS SAM - the AWS Serverless Application Model - for deployment.  SAM is an open-source framework for building, testing, and deploying serverless applications on AWS.  It's an extension of AWS CloudFormation that's simpler to use than pure CloudFormation, and it's good for defining serverless resources like AWS Lambda functions and Step Function state machines.

The `sam` command-line tool reads a `template.yaml` configuration file that we keep in our repository, and that template file lets us declaratively define what our AWS resource Stack should look like.  The declarative definition lets us say what we want the final state our resource Stack to look like, and SAM and CloudFormation automatically take care of the step-by-step details of how to build it.  We don't need to script all of those steps ourselves.

Although it should technically be possible to set up the same resource Stack with pure CloudFormation, it would be more complicated.

Our SAM template declares everything that our pipeline needs: an S3 bucket, three Lambda functions, a Step Functions state machine, an EventBridge trigger, roles, and permission policies.  When we deploy, a resource Stack is set up that manages all of these things. Later on, if we decide that we're done with these resources and we want to stop and delete them, SAM makes it easy to deprovision them all at once.  Imagine setting up and cleaning up all of these resources manually!  Actually, don't imagine that -- it would be terrible!

On a Mac, you can install the SAM CLI with Homebrew:

`brew install aws-sam-cli`

Once you have SAM installed, you can run the commands below to build your project and then deploy, update, and delete your stack.

## Build the project

You need to build your serverless application before you can deploy it.  This build process requires you to have Docker installed locally. Install Docker (if you don't have it already), start Docker, and then run the following command:

`sam build --use-container`

## After building, deploy the project

The command below will run an interactive deployment process, prompting for the bucket name and other template.yaml parameters that apply to your desired setup.

`sam deploy --guided`

NOTE: The command above is NOT actually the exact command that you will use! More arguments are needed. Read on!

When you run this, you'll be prompted for some values. Here are some example values that you could use (and any blank values use the default values shown in brackets):

```
Stack Name [sam-app]: culai-avery-index-desc
AWS Region [us-east-1]:
Parameter BucketName []: culai-avery-index-desc
#Shows you resources changes to be deployed and require a 'Y' to initiate deploy
Confirm changes before deploy [y/N]: y
#SAM needs permission to be able to create roles to connect to the resources in your template
Allow SAM CLI IAM role creation [Y/n]:
#Preserves the state of previously provisioned resources when an operation fails
Disable rollback [y/N]: N
Save arguments to configuration file [Y/n]: Y
SAM configuration file [samconfig.toml]:
SAM configuration environment [default]:
```

In cases above where you see something like "[y/N]", this means that options include "y" or "n", and whichever letter is capitalized is the default value you would get if you don't enter a value.

**Important:** Make sure your stack name (from the Stack Name interactive field) is not too long. From our testing, it seems like 26 characters is as high as we want to go. Any longer and it will get truncated, and if you have a highly restrictive set of IAM permissions defined you'll run into issues where your truncated name doesn't match your IAM permission rules. Imagine an IAM permission that grants this process access to operations on a stack called "the-greatest-stack-in-the-world". If that name gets automatically truncated and your stack ends up being called "the-greatest-stack-in-the-", then the truncated stack name won't match your "the-greatest-stack-in-the-world" IAM rules and you'll get tons of permission denied errors. If you're like us, and you try to be as explicit and locked-down as you can about permissions, IAM permission management is one of the more challenging parts of deploying any kind of Stack with lots of resources. It usually involves some trial and error: attempt a deployment, receive a permission error, update permissions, repeat until there are no more permission errors.

**Also important:** We like the pattern of using IAM roles for deployments, meaning that the user performing a deployment assumes a specific role in order to perform the deployment. For us, this means supplying a `--profile` that is configured to assume the required role. So in our case, a `sam deploy` operation command will look something like this:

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
# Note: We require multi-factor authentication to assume a role.  The value below is a placeholder example of this. You can find your actual device name by running `aws iam list-mfa-devices --user-name someuser --profile someuser`
mfa_serial = arn:aws:iam::000000000000:mfa/my-phone-where-i-set-up-2fa
```

## Deleting a deployed stack and its associated resources

SAM lets us delete all of our deployed resources at once, which is really convenient, but there's one catch: One of the resources in our Stack is an S3 bucket, and Amazon S3 bucket deletions will fail if the bucket contains any objects. This is a good S3 safety measure, since accidentally deleting a non-empty bucket could be pretty terrible, but it means that we need to manually delete all S3 objects in the bucket before running `sam delete` on our Stack.

After deleting all objects in the S3 bucket, run the following command to delete the Stack:

`sam delete --profile culai-avery-index-desc-deployer-role`

## You can tail the deployed stack logs to watch for progress or errors

If you add an IAM policy to your deployer role that grants it permission to view CloudWatch logs for your Stack, you can run these two commands sequentially to tail the Stack logs:

  - First export your credentials to ENV variables in your terminal, referencing the `--profile` that assumes your deployer role:

    `eval "$(aws configure export-credentials --profile culai-avery-index-desc-deployer-role --format env)"`

  - And then once those env variables are in place, you can run this right after to tail the logs of a specifically named stack:

    `sam logs --stack-name culai-avery-index-desc --tail`

You might be wondering: Why do I need to export my credentials? Can't I just pass a `--profile` argument to `sam logs` instead? Using `--profile` might work if you're calling `sam logs` with a profile associated with a user who has permission to view the CloudWatch logs, but if your `--profile` **assumes a role** there seems to be an issue where the AWS credentials don't get passed properly by the `sam logs` command.  Exporting the credentials gets around that issue.

## Deploying Changes to an Existing Stack

You can make changes to your `template.yaml` or application `src/` directory files and re-deploy without needing to tear down the entire stack.  All you need to do is run a new `sam build` followed by a `sam deploy`.  Follow these steps:

1. Make your change locally in the `src/` directory and save.
2. Run the build command: `sam build --use-container`
3. Run the deploy command: `sam deploy --profile culai-avery-index-desc-deployer-role --guided`
4. Follow the prompts to complete your deployment -- ideally using exactly the same parameters that were supplied in your previous deployment, to minimize changes to the Stack. In the interactive deployment prompts, these parameters should appear in brackets (as defaults) if you chose during your last deployment to save your deployment parameters in a top level samconfig.toml file. If someone else on your team performed the earlier deployment, you may not have these settings saved (and may not have a `samconfig.toml` file).  Fortunately, your subsequent deployment will generate a `samconfig.toml` file for you if you say yes to the "Save arguments to configuration file" prompt when you deploy.

The `samconfig.toml` file is git ignored because it contains internal information about our configuration options.

SAM, which uses cloud formation behind the scenes, will preserve unchanged resources and only modify those that need to be updated. For this project, deployed updates to an existing stack will usually only modify the state machine and the three Lambda functions that run the JavaScript code.

## Notes About Earlier Versions of This Project

- Our `template.yaml` configuration used to have `GeneratorModelId`, `AssessorModelId`, and `RubricPrefix` parameters, but these have been removed because models and rubrics are now set per batch in `description-config.json`. If your `samconfig.toml` still lists any of these parameters in `parameter_overrides`, delete them, or the deploy may fail with an error that those parameters don't exist in the template.
