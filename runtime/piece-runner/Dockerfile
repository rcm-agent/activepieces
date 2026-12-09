FROM public.ecr.aws/lambda/nodejs:22

RUN dnf -y upgrade --releasever=latest && dnf clean all

WORKDIR ${LAMBDA_TASK_ROOT}/runtime/piece-runner
COPY runtime/piece-runner/package.json runtime/piece-runner/package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev
COPY runtime/piece-runner/*.mjs ./
# BEGIN GENERATED PIECES (sync-pieces.mjs)
COPY packages/pieces/community/slack/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/slack/package.json
COPY packages/pieces/community/discord/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/discord/package.json
COPY packages/pieces/community/google-sheets/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/google-sheets/package.json
COPY packages/pieces/community/google-calendar/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/google-calendar/package.json
COPY packages/pieces/community/google-drive/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/google-drive/package.json
COPY packages/pieces/community/microsoft-outlook/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/microsoft-outlook/package.json
COPY packages/pieces/community/microsoft-outlook-calendar/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/microsoft-outlook-calendar/package.json
COPY packages/pieces/community/microsoft-teams/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/microsoft-teams/package.json
COPY packages/pieces/community/microsoft-excel-365/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/microsoft-excel-365/package.json
COPY packages/pieces/community/microsoft-onedrive/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/microsoft-onedrive/package.json
COPY packages/pieces/community/microsoft-sharepoint/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/microsoft-sharepoint/package.json
COPY packages/pieces/community/service-now/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/service-now/package.json
COPY packages/pieces/community/docusign/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/docusign/package.json
COPY packages/pieces/community/shippo/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/shippo/package.json
COPY packages/pieces/community/quickbooks/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/quickbooks/package.json
COPY packages/pieces/community/quickbooks-sandbox/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/quickbooks-sandbox/package.json
COPY packages/pieces/community/xero/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/xero/package.json
COPY packages/pieces/community/microsoft-dynamics-365-business-central/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/microsoft-dynamics-365-business-central/package.json
COPY packages/pieces/community/shopify/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/shopify/package.json
COPY packages/pieces/community/onfleet/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/onfleet/package.json
COPY packages/pieces/community/stripe/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/stripe/package.json
COPY packages/pieces/community/linear/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/linear/package.json
COPY packages/pieces/community/airtable/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/airtable/package.json
COPY packages/pieces/community/jira-cloud/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/jira-cloud/package.json
COPY packages/pieces/community/hubspot/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/hubspot/package.json
COPY packages/pieces/community/zendesk/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/zendesk/package.json
COPY packages/pieces/community/intercom/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/intercom/package.json
COPY packages/pieces/community/twilio/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/twilio/package.json
COPY packages/pieces/community/sendgrid/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/sendgrid/package.json
COPY packages/pieces/community/resend/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/resend/package.json
COPY packages/pieces/community/monday/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/monday/package.json
COPY packages/pieces/community/calendly/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/calendly/package.json
COPY packages/pieces/community/attio/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/attio/package.json
COPY packages/pieces/community/klaviyo/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/klaviyo/package.json
COPY packages/pieces/community/supabase/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/supabase/package.json
COPY packages/pieces/community/trello/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/trello/package.json
COPY packages/pieces/community/pagerduty/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/pagerduty/package.json
COPY packages/pieces/community/sendinblue/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/sendinblue/package.json
COPY packages/pieces/community/posthog/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/posthog/package.json
COPY packages/pieces/community/front/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/front/package.json
COPY packages/pieces/community/whatsapp/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/whatsapp/package.json
COPY packages/pieces/community/woocommerce/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/woocommerce/package.json
COPY packages/pieces/community/cal-com/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/cal-com/package.json
COPY packages/pieces/community/coda/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/coda/package.json
COPY packages/pieces/community/apollo/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/apollo/package.json
COPY packages/pieces/community/close/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/close/package.json
COPY packages/pieces/community/salesloft/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/salesloft/package.json
COPY packages/pieces/community/pandadoc/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/pandadoc/package.json
COPY packages/pieces/community/aircall/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/aircall/package.json
COPY packages/pieces/community/crisp/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/crisp/package.json
COPY packages/pieces/community/postmark/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/postmark/package.json
COPY packages/pieces/community/mailgun/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/mailgun/package.json
COPY packages/pieces/community/firecrawl/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/firecrawl/package.json
COPY packages/pieces/community/tally/package.json ${LAMBDA_TASK_ROOT}/packages/pieces/community/tally/package.json
# END GENERATED PIECES (sync-pieces.mjs)
RUN npm run check-versions \
  && rm -rf /var/lang/lib/node_modules/npm /var/lang/lib/node_modules/corepack /var/lang/bin/npm /var/lang/bin/npx /var/lang/bin/corepack /var/runtime/node_modules/@aws-sdk /usr/local/bin/aws-lambda-rie

CMD ["runtime/piece-runner/lambda.handler"]
