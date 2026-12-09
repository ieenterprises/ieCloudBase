# ieCloudbase & ieSandbox

All-in-one cloud platform by **ieEnterprises** featuring isolated **ieSandbox** execution environments, **App Hosting** (Web Services, Static Sites, PostgreSQL with Records Studio, Key-Value/Redis, Blueprints), **Domain Reselling & DNS**, **Recallable Business Email Hosting**, and **Paystack Multi-Currency Billing**.

## Core Components

- **ieSandbox (`https://sandbox.iecloudbase.com`)**: Isolated, on-demand container execution environments behind a REST & TypeScript SDK API, with Snapshots & Images, interactive Playground, and per-user API Keys.
- **App Hosting (`*.apps.iecloudbase.com`)**: Deploy Web Services, Static Sites, PostgreSQL (with Records Studio for Auth, Tables, SQL & Storage), Key-Value (Redis), and Blueprints.
- **Email Hosting (`mail.iecloudbase.com`)**: Business domain email admin console (DKIM, SPF, DMARC, mailboxes, aliases, group mail) and standalone Recallable Webmail.
- **Domain Search & DNS**: Real-time domain registration, DNS record management, and automated mail/hosting routing.

## Get Started

| I want to… | Read |
| --- | --- |
| Run ieSandbox on a Linux host with Sysbox | [docs/quickstart-linux.md](docs/quickstart-linux.md) |
| Run the Firecracker runner on a KVM host | [docs/quickstart-firecracker-linux.md](docs/quickstart-firecracker-linux.md) |
| Develop on macOS | [docs/quickstart-macos.md](docs/quickstart-macos.md) |
| Deploy to Kubernetes | [docs/quickstart-k8s.md](docs/quickstart-k8s.md) |
| Call the ieSandbox API | [docs/API.md](docs/API.md) · [TypeScript SDK](sdk/README.md) |
| Build and test | [docs/development.md](docs/development.md) |

## License

Source under the [ieCloudbase License](LICENSE.md). Enterprise modules (`.ee` files/directories) are governed by the [ieCloudbase Enterprise License](LICENSE_EE.md).
