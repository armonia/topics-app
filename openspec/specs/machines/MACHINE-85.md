### Requirement: MACHINE-85 - Reconciling a node that is up to date does not reload its service manager

The node reconciliation runs about once a minute. When the Claude CLI updater files are already on the node and its timer is enabled and running, it SHALL NOT reload systemd, neither directly nor through `systemctl enable`, which reloads on its own: a reload every minute puts the values of the unit files back over the limits set at runtime.

MISURA: `python3 deploy/cloud-node/test_node_pool.py` green.

#### Scenario: second lap on an up to date node
- **GIVEN** a node where the updater was installed by the previous lap
- **WHEN** the installation runs again
- **THEN** it SHALL call neither `systemctl daemon-reload` nor `systemctl enable`

#### Scenario: timer switched off
- **GIVEN** the files are unchanged and the timer is not active
- **THEN** the installation SHALL enable and start it
