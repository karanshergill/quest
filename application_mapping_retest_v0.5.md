# Retest of the Application Mapping Specification v0.5

25 December 2026

## Result

v0.5 passed. All 15 questions of section 2 were answered correctly for both test applications, under the conditions agreed on: no API documentation, two hosts, a process with several people, and requests changed on purpose.

| | v0.4 | v0.5 |
|---|---|---|
| Questions answered correctly | 6 of 15 (8 partly, 1 contradictory) | 15 of 15 |
| Request fields whose source is known | 3 of 66 | 115 of 128 |
| Operations whose request fields got mixed up, because two had the same name | about 20 of 398 | 0 of 398 |
| Statements recorded for one feature | 193 | 71 |
| Decisions that a person has to make for one feature | 51 | 23 |
| Length of the text | 10,904 words | 20,454 words |

## How it was tested

**Two real applications.** Vikunja, a task manager, on two hosts and in two releases. Wagtail, a news site with an approval process, on a public host and an admin host.

**Small programs that I wrote** for rules that these two do not use: a help desk that has one address for all operations (GraphQL), in two releases, and a file cabinet with sign-in through another site.

| Check | Result |
|---|---|
| On the running applications: routes clicked in a browser, processes run by new people, access attempts | 6,778 of 6,778 right |
| Of these, attempts on the two real applications to do something as a certain person | 1,409: none wrong, 75 left open by the map |
| Against the recorded traffic, by separate programs | 364,965 of 364,965 right |
| Answers by a separate AI agent that had only the 12 views and no background | 27 of 28 right, 1 partly |
| Review of the text by another AI agent | 29 points; nearly all were right, and those are fixed |
| Mistakes planted in my programs, to see whether the checks notice them | 289 |

In the last complete run, 16 of the 289 planted mistakes got past the checks. In the first round it had been 25 of 40. Each of them has a new or stricter test now that notices it.

Questions 1, 9, 10, 12, 13, and 15 concern the records themselves, so they were checked only against the recordings. Question 5, the meaning of fields, had a single check on a running application.

## What failed at first

The numbers above are clean because these failures changed the rules or the programs:

- **Evidence.** Statements with different evidence had been merged into one. Only 32,483 of 120,610 links to evidence were right, and 61,692 checks had not noticed it.
- **Access.** On the first run, 6 of 801 predictions for Vikunja and 18 of 384 for Wagtail were wrong. About half of the permissions that had been worked out from requests rested on a request of another operation.
- **Pages that change once more.** Vikunja's "not available" page lasts about one second and is then replaced by a "Not found" page. The map had recorded the first one as the result. Now a page counts only once it is at rest.
- **Old copies.** Notifications contain an old copy of a task. Its values were taken for the present ones, so "mark as undone" was also recorded as a renaming.
- **Two releases in one map.** 160 of 1,013 comparisons were wrong. The older release sends all 16 values of a task with every change, so a field that was sent did not show what had been changed.
- **Refused requests with an effect.** Wagtail refuses a request to publish but still stores the draft. The map had said nothing about it.
- **Repeated requests.** A request that the page sends every 0.9 seconds was credited to nearly every click.
- **Values and their sources.** The number of a share was read as the number of a user. The ID of an editing session was said to come from the page address, because the two had matched once by chance.
- **Missing answers.** 145 of 284 response fields in Vikunja and 213 of 316 in Wagtail were recorded, but no view returned them.

My checks were wrong several times as well. One answer in my own key was wrong, and the agent was right. One round of planted mistakes looked better than it was, because a check failed even without a mistake. Some rules were wrong in the same way in the program and in its check, and only the review of the text found them.

## What this does not prove

- Two real applications cannot show that the model fits every application.
- I wrote the specification, the programs that build the maps, and most of the checks. The same misunderstanding can be in all three.
- Three parts were tried only on made-up cases: the link between two records that mean the same thing (`same_as`), permissions that forbid something (`block`), and the hint that a role may be missing.
- No map in the test contains webhooks, scheduled jobs, dialogs of the browser itself, or process steps that are only an event or an operation. The text covers them, but that part is untested.
- A map knows only results that someone has seen. On the first try, 2 of 25 routes ended elsewhere because the recording did not contain that case.
- Comparing two releases takes two calls.

## Choices that you should check

1. **No guessing about access.** Besides yes and no, the answer can be "unknown", "depends", "disputed", or "possibly applicable".
2. **Permissions and rules that were worked out from requests always need a person's confirmation.**
3. **A person may extend a result to another operation.** The answer then names the operation that was really tried.
4. **Requests changed on purpose never describe normal use.** They show only what the server does with them.
5. **An observation does not store which revision of a definition it saw.** v0.1 said that observations and claims must both do so. In v0.5 a claim still does. For an observation, the revision follows from its context, such as the release and the person.
6. **An entry in a list or an old copy does not show that someone can open an object.** A refusal alone does not show that the object exists.
7. **A rule belongs to an operation only if it binds everyone.** If it binds only some roles, it is a limit of their permissions.
8. **Two equal requests are enough** to call a value fixed.
9. **Five seconds without a change** mean that a page is at rest.
10. **Hosts outside the application are left out**, such as a sign-in provider, unless the scope includes them.
11. **A request that needs rights on two objects counts as two operations.** An example is moving a task into another project: it succeeds only if the person may do both.

## Where the test material is

The test programs, recordings, and maps are in `/tmp/claude-0/s/869972045013/scratchpad/trial/v5`. This is a temporary folder that can be cleared after the session.
