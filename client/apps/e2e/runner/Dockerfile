# The browser runner of `run.sh` for a stack behind a private CA (E2E_STACK_PROFILE=tls): the Playwright image of the plain runner
# plus the test CA that run.sh made for this one run, trusted by the engines that can be given one without ignoring any
# certificate error:
#   - Chromium reads the NSS database of its HOME: /opt/e2e-nss, copied into HOME by e2e-with-ca at start;
#   - WebKit and Node read the system store: update-ca-certificates.
# Firefox is not covered: the Firefox that Playwright ships ignores enterprise policies, autoconfig and the system store, and its
# profile is made by Playwright at launch, so no way to trust a private CA was found (docs/development.md). run.sh refuses it.
# The build context is made by run.sh: this file, with-ca.sh and the run's ca.crt (a public certificate; its key never leaves the run).
FROM mcr.microsoft.com/playwright:v1.65.0-noble
RUN apt-get update && apt-get install -y --no-install-recommends libnss3-tools ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY ca.crt /usr/local/share/ca-certificates/penfii-e2e-test-ca.crt
RUN update-ca-certificates \
 && mkdir -p /opt/e2e-nss \
 && certutil -d sql:/opt/e2e-nss -N --empty-password \
 && certutil -d sql:/opt/e2e-nss -A -t "C,," -n penfii-e2e-test-ca -i /usr/local/share/ca-certificates/penfii-e2e-test-ca.crt \
 && chmod -R a+rX /opt/e2e-nss
COPY with-ca.sh /usr/local/bin/e2e-with-ca
RUN chmod 755 /usr/local/bin/e2e-with-ca
