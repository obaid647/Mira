# Business configuration and document ingestion

Provision the tenant, Retell routing, and any required Google Calendar connection using the [operator API](multi-tenancy.md). After first publication, business and service edits go through the import and approval workflow.

## Import and approval

Run the private CLI from a trusted operator environment with the backend database connection. Set `CONFIGURATION_OPERATOR` to the accountable operator identity. Set `CONFIGURATION_ENVIRONMENT=sandbox` only in an isolated staging deployment. The default is `live`. Fixture activation requires a sandbox deployment and a business provisioned with `isSampleData: true`. The supplied Cambridge Painting files are classified as fixtures.

For the CLI, configure the database connection, the operator identity, and the deployment mode. The server validates its provider settings separately.

```sh
npm run business:import -- stage --business TENANT --workbook business.xlsx --knowledge knowledge.docx
npm run business:import -- preview --business TENANT --batch BATCH_ID
npm run business:import -- approve --business TENANT --version VERSION_ID --approver "Client approver" --evidence APPROVAL_RECORD --hash WORKBOOK_SHA256 --hash DOCX_SHA256
npm run business:import -- publish --business TENANT --version VERSION_ID --expected-active none
npm run business:import -- search-knowledge --business TENANT --query FAQ01
npm run business:import -- list-knowledge-gaps --business TENANT --limit 50
npm run business:import -- export-knowledge --business TENANT --output approved-knowledge.docx
npm run business:import -- rollback --business TENANT --version PRIOR_VERSION_ID --expected-active CURRENT_VERSION_ID
```

- Use `--fixture` for fictional data. Use a new configuration version label for each new valid submission. For workbook-only imports, omit the Word file, its hash, and the knowledge version from the workbook. A repeated upload of exact files returns the original batch.
- `stage` returns a batch ID, hashes, row diagnostics, and a version ID when validation succeeds. Exit code `2` means the batch was recorded with validation errors. Exit code `1` means the command failed. Originals are private database records.
- Review the preview and client approval before recording approval. Keep the approval evidence in the operator's approval system and provide its reference. The approval must identify the tenant and source hashes. Check descriptive answers for conflicts with structured workbook facts.
- For subsequent publications and rollbacks, pass the currently active version ID. Reconcile open booking attempts before activation. Use `search-knowledge --service EXTERNAL_SERVICE_ID` to include answers scoped to that service. Export creates a new file with the active approved answers. If manually attaching it to a test agent, match the tenant and active version and remove stale copies after changes.
- Use `list-knowledge-gaps` from the private operator CLI to review recent gaps for a single tenant. A gap can have a reason without a stored summary. Add useful caller-facing answers to the DOCX and follow the usual review and publication workflow.

## Excel v1 template

Use an `.xlsx` file with the eight exact sheet names below. Put headers on row 1, including on empty tables. Column order may vary except for `Business Info`. Separate list values with semicolons. Use `true` and `false` for booleans, ISO dates (`YYYY-MM-DD`) for effective dates, and 24-hour local text (`HH:mm`) for hours. Amounts and quantity bounds use plain decimal notation with up to eight fractional digits. Blank means unknown. Enter zero explicitly.

| Sheet | Column headers |
|---|---|
| Business Info | `key`, `value` |
| Services | `service_id`, `service_name`, `description`, `aliases`, `offered`, `manual_quote_required`, `appointment_type_ids`, `inclusions`, `exclusions`, `restrictions`, `emergency_eligible`, `estimates_enabled` |
| Pricing | `rate_id`, `service_id`, `component_key`, `component`, `pricing_method`, `quantity_field_id`, `unit`, `low_rate`, `high_rate`, `effective_from`, `effective_to`, `materials_included`, `notes` |
| Quote Inputs | `service_id`, `field_id`, `label`, `input_type`, `unit`, `required`, `allowed_values`, `approved_default`, `validation_min`, `validation_max`, `question`, `required_value_for_estimate`, `nonzero_group` |
| Adjustments | `adjustment_id`, `service_id`, `trigger_field_id`, `operator`, `trigger_value`, `adjustment_type`, `low_value`, `high_value`, `applies_to_rate_ids`, `calculation_order`, `stackable`, `notes` |
| Appointments | `appointment_type_id`, `name`, `purpose`, `location`, `duration_minutes`, `ai_bookable`, `staff_review_required`, `buffer_before_minutes`, `buffer_after_minutes`, `lead_time_minutes`, `calendar_ref`, `fee_policy`, `reschedule_allowed`, `cancel_allowed`, `reschedule_notice_minutes`, `cancel_notice_minutes`, `estimate_required` |
| Business Hours | `day_of_week`, `opens_local`, `closes_local`, `closed` |
| Service Areas | `area_id`, `country`, `region`, `city`, `postal_prefix`, `supported`, `service_ids`, `notes` |

Set `schema_version` to `1`. Supply `configuration_version`, `business_name`, `timezone` (IANA), and `currency` (ISO 4217). Optional keys are `knowledge_version`, `public_phone` (E.164), `public_email`, `public_address`, `marketing_email`, `transfer_phone`, `booking_search_horizon_days`, `booking_notice_minutes`, and `slot_interval_minutes`. Pricing keys become required when estimates are enabled.

Business capability flags default to false. The keys are `estimates_enabled`, `direct_booking_enabled`, `lead_capture_enabled`, `service_area_check_enabled`, `verification_required`, and `transfer_enabled`. Transfer requires a phone. Area checking requires a supported area. Direct booking requires hours and a bookable direct appointment type linked to an offered service.


An approved `marketing_email` is used only when marketing redirection is enabled and solicitation is confirmed. A missing email allows the agent to decline politely. Transfer uses `transfer_phone` during the published Business Hours and also requires the documented operator attestation after a staging test. Set workflow flags and routing values in the workbook. The DOCX remains the source for approved caller-facing answers.

- **Services and hours** keep service IDs stable across renames. Each service needs `offered` and `manual_quote_required`. Optional service-level `estimates_enabled=false` disables estimates for that service. Blank lets the business setting and manual-quote policy govern. Use English weekday names. Add separate rows for separate windows on the same day. A closed day takes one row with `closed=true` and empty times.
- **Rates and quote inputs** use `flat`, `per_unit`, or `hourly` methods. Per-unit and hourly components require a numeric field with the same unit. Use `hour` for hourly rates. Input types are `number`, `integer`, `boolean`, and `enum`. Enum inputs need allowed values. Effective dates are start-inclusive and end-exclusive. An empty end date is open-ended. Keep the same component key and use distinct rate IDs across date ranges.
- **Adjustments** use `eq` for equality and `amount` or `percent` for adjustment type. Signed adjustment values support reductions. Express percentages as percentage points, with a lower bound of `-100` for percentages. List one or more rates from the same service. Use unique calculation orders within each service. Adjustments whose conditions can overlap on a rate must allow stacking.
- **Appointments and coverage** use `direct` or `assessment` for purpose, and `on_site`, `at_business`, or `remote` for location. Leave `calendar_ref` blank for the tenant's selected calendar. Coverage requires a two-letter country code and a city or postal prefix. An empty service list makes the area rule business-wide. When a row specifies multiple location fields, all must match. Use consistent region labels. Matching service-specific rules take precedence, followed by longest postal prefix and additional city or region detail. Equally specific rules with conflicting results require staff review.

Appointment availability resolves all eligible published types for the verified scope and applies the configured area and customer verification requirements. Service area lookup is available independently with a deployment signing secret.

Excel audit sheets `Start Here`, `Rate Audit`, `Quote Check`, and `Math Tests` are ignored as business data. Imported cells must contain values. Workbooks and DOCX files are capped at 5 MiB compressed and 30 MiB expanded each. Macros, embedded objects, external links, and unsafe archives are rejected.

### Approving estimate policies

| Business Info key | Required value for automatic estimates |
|---|---|
| `estimate_tax_policy` | `included` for rates and a project minimum that already include tax. Use `excluded` for prices before tax. |
| `estimate_tax_rate_percent` | Approved percentage points from `0` to `100`. Enter `0` explicitly when no tax applies. |
| `minimum_project_charge` | Approved project minimum in the same tax basis as the rates. Enter `0` explicitly when there is no minimum. |
| `estimate_rounding` | `project_half_up`. Sum exact component amounts, apply adjustments and the project minimum, then calculate tax. Round net and gross at the project level to the currency’s minor unit. Tax is their difference. |

For a fixed charge, leave quantity and unit blank. For variable charges, keep each component’s rate dates continuous over the period when quoting should be available. All components need a single applicable rate on the tenant’s local date. A fixed adjustment applies to each listed rate. A percentage adjustment applies to each listed rate’s running component amount after earlier adjustments. Currency rounding happens at the project level. The persisted audit preserves exact line amounts so totals can be reconstructed without summing rounded display lines.

Use `required_value_for_estimate` to require a particular valid caller answer, such as `true` on a boolean scope check. Such a field must be required and have an empty default. Use `nonzero_group` on two or more required numeric fields for the same service when at least one quantity must be positive. An adjustment trigger needed for a current rate must be known before calculation. Fields and questions should contain caller-facing data. Keep private notes and operational instructions in operator material.

Retell uses the published field ID and can resolve an unambiguous match to the field's label. Use distinct labels for different quantities within a service. For square-foot and square-metre measurements, use `sq_ft` or `sq_m` with an optional underscore qualifier such as `sq_ft_wall`. Once the field is identified, Mira accepts equivalent names and symbols for the base unit, including `ft²` and `m²`. Supply the exact published ID for custom units.

Import a new version with approved pricing settings to enable estimates on older publications. If a policy, rate, or eligibility decision is incomplete, Mira offers staff assessment. Configuration requiring customer verification uses staff assistance until that verification workflow is available.

## Word v1 template

Use built-in Word Heading styles for topic headings. Use body paragraphs for metadata and question blocks. Each answer is one paragraph. `Service ID` is optional and limits the answer to a service ID from the workbook. `Topic` is an optional label. Add up to 20 optional `Also ask` paragraphs before the answer to cover common phrasings for the same question. Keep pricing, service eligibility, contacts, hours, scheduling, and coverage rules in the workbook.

```text
schema_version: 1
knowledge_version: approved-knowledge-v1

Preparation
FAQ01 | Question: How should I prepare for the visit?
Also ask: What should I do before the visit?
Service ID: VISIT-SERVICE
Answer: [NOT PROVIDED]
```

Set the Heading style on “Preparation” and replace the placeholder with approved caller-facing text. Preserve question IDs across revisions. Blank and placeholder answers, instructional paragraphs outside answer blocks, tracked changes, and comments are excluded. The Word version must exactly match the workbook's `knowledge_version`.

Caller-facing lookup compares the question to the normalized approved questions and alternate phrasings. Include distinct questions for distinct policies. Service-scoped answers take precedence for their service. If matching entries at the same scope disagree, the agent offers staff assistance.

The automated fixture pair in `tests/fixtures/configuration.ts` exercises the format with painting and mobile bicycle service.

## Appointment policies

Give each appointment type a stable ID and a caller-facing name. Classify direct service or assessment (including estimate visits and consultations), select on_site, at_business or remote, and assign the type to every eligible service. Set AI booking permission, manual review, duration, buffers and notice. The tenant direct-booking flag applies to direct service.

The Appointments sheet accepts optional columns `reschedule_allowed`, `cancel_allowed`, `reschedule_notice_minutes`, `cancel_notice_minutes` and `estimate_required`. Changes need explicit published permission per type. Blank permission routes a change to staff. A notice limit applies to time remaining until the original visit. Estimates are optional by default. An explicit prerequisite requires an estimate from the same call, service scope, geographic context and publication. Approved fee policy text can be read back. Phase 4 does not collect fees.

Publish revised workbooks through the normal review process. Refresh call context after publishing or rolling back. See [Phase 4 testing](phase-4-testing.md).

### Phase 6 workbook fields

Use the approved business information, services, pricing, coverage and appointment fields for new imports. Remove retired appointment SMS, reminder, marketing and staff-dispatch settings from the Business Info sheet before staging it. Active published records and their source files are preserved.
