# Jobs and channels under their project

## What

Recurring jobs and group channels with no project get a proposal when their name or folder says one, and the person confirms, corrects or refuses it from the Automations view. A project holds several channels: `project_channels` takes the values of `projects.channel_chat`, which stays in place and is no longer read.

## Why

A view of agents, automations and channels ordered by project starts empty when nothing has a project. Placing hundreds of rows by hand is the work a name match saves; linking them without asking would put some in the wrong place.

Req: PROJECT-LINKS-01
Req: PROJECT-LINKS-02
Req: PROJECT-CHANNEL-01
