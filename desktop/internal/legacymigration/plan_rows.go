package legacymigration

import (
	"context"
	"database/sql"
	"strings"
)

type rawGroup struct {
	row        int64
	id, name   sql.NullString
	quarantine bool
}
type rawProfile struct {
	row              int64
	id, name, group  sql.NullString
	number           sql.NullInt64
	groupKind, trash int
	quarantine       bool
}
type rawExtension struct {
	row        int64
	id         sql.NullString
	quarantine bool
}

func buildPlans(ctx context.Context, db readQueries, p *MigrationPlan) error {
	if e := buildGroups(ctx, db, p); e != nil {
		return e
	}
	if e := buildProfiles(ctx, db, p); e != nil {
		return e
	}
	if e := buildExtensions(ctx, db, p); e != nil {
		return e
	}
	if e := buildAssignments(ctx, db, p); e != nil {
		return e
	}
	if int64(len(p.Groups)) != p.Report.Groups || int64(len(p.Profiles)) != p.Report.Profiles ||
		int64(len(p.Extensions)) != p.Report.Extensions || int64(len(p.Assignments)) != p.Report.Assignments {
		return ErrIntegrity
	}
	summarize(p)
	if p.Summary.GroupCandidates+p.Summary.GroupBlocked != p.Report.Groups ||
		p.Summary.ProfileCandidates+p.Summary.ProfileBlocked+p.Summary.ProfileArchived != p.Report.Profiles ||
		p.Summary.OpaqueProfiles != p.Report.SafeStorageHeaders+p.Report.AESHeaders ||
		p.Summary.ActiveRows != p.Report.ActiveProfiles || p.Summary.RecycledRows != p.Report.TrashedProfiles || p.Summary.UnknownStatusRows != p.Report.UnclassifiedTrashStatus {
		return ErrIntegrity
	}
	return nil
}

func buildGroups(ctx context.Context, db readQueries, p *MigrationPlan) error {
	rows, e := db.QueryContext(ctx, "SELECT g.rowid,"+boundedText("g.id", 64)+","+boundedText("g.name", 400)+
		",EXISTS(SELECT 1 FROM main.record_decode_failures f WHERE f.kind='group' AND f.id=g.id) FROM main.groups g ORDER BY g.rowid")
	if e != nil {
		return sqlFailure(ctx, ErrSchema)
	}
	raw := make([]rawGroup, 0, int(p.Report.Groups))
	for rows.Next() {
		var r rawGroup
		if e = rows.Scan(&r.row, &r.id, &r.name, &r.quarantine); e != nil {
			rows.Close()
			return ErrSchema
		}
		raw = append(raw, r)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return sqlFailure(ctx, ErrSchema)
	}
	p.Groups = make([]GroupPlan, 0, len(raw))
	for _, r := range raw {
		g := GroupPlan{SourceRow: rowRef(r.row), LegacyID: safeLegacyID(r.id, false), Name: safeLegacyName(r.name), Disposition: MetadataCandidate, Issues: []IssueCode{}}
		probe, e := probePayload(ctx, db, "groups", r.row)
		if e != nil {
			return e
		}
		g.Payload = probe.kind
		block := func(code IssueCode) { g.Issues = addIssue(g.Issues, code); g.Disposition = Blocked }
		if g.LegacyID == "" {
			block(InvalidID)
		}
		if g.Name == "" {
			block(InvalidName)
		}
		if r.quarantine {
			block(Quarantined)
		}
		if issue := payloadIssue(probe); issue != "" {
			block(issue)
		} else {
			if safeLegacyID(probe.id, false) != g.LegacyID || g.LegacyID == "" {
				block(IdentityMismatch)
			}
			// Legacy group rows historically did not all store a name in
			// their object; the dedicated SQL name remains the safe hint.
			if probe.nameType != "missing" && (safeLegacyName(probe.name) != g.Name || g.Name == "") {
				block(NameMismatch)
			}
		}
		p.Groups = append(p.Groups, g)
	}
	return markCollisions(len(p.Groups), func(i int) string { return p.Groups[i].LegacyID }, func(i int) {
		g := &p.Groups[i]
		g.Disposition = Blocked
		g.Issues = addIssue(g.Issues, CaseCollision)
	})
}

func buildProfiles(ctx context.Context, db readQueries, p *MigrationPlan) error {
	q := "SELECT p.rowid," + boundedText("p.id", 64) + "," + boundedText("p.name", 400) + "," + boundedText("p.group_id", 64) +
		", CASE WHEN typeof(p.number)='integer' AND p.number BETWEEN 1 AND 9007199254740991 THEN p.number END," +
		"CASE WHEN p.group_id IS NULL OR (typeof(p.group_id)='text' AND p.group_id='') THEN 0 WHEN typeof(p.group_id)='text' AND length(CAST(p.group_id AS BLOB))<=64 THEN 1 ELSE 2 END," +
		"CASE WHEN typeof(p.trashed)='integer' AND p.trashed IN (0,1) THEN p.trashed ELSE -1 END," +
		"EXISTS(SELECT 1 FROM main.profile_decode_failures f WHERE f.id=p.id) FROM main.profiles p ORDER BY p.rowid"
	rows, e := db.QueryContext(ctx, q)
	if e != nil {
		return sqlFailure(ctx, ErrSchema)
	}
	raw := make([]rawProfile, 0, int(p.Report.Profiles))
	for rows.Next() {
		var r rawProfile
		if e = rows.Scan(&r.row, &r.id, &r.name, &r.group, &r.number, &r.groupKind, &r.trash, &r.quarantine); e != nil {
			rows.Close()
			return ErrSchema
		}
		raw = append(raw, r)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return sqlFailure(ctx, ErrSchema)
	}
	groups := map[string]Disposition{}
	for _, g := range p.Groups {
		if g.LegacyID != "" {
			groups[g.LegacyID] = g.Disposition
		}
	}
	p.Profiles = make([]ProfilePlan, 0, len(raw))
	for _, r := range raw {
		v := ProfilePlan{SourceRow: rowRef(r.row), LegacyID: safeLegacyID(r.id, false), Name: safeLegacyName(r.name),
			LegacyGroupID: safeLegacyID(r.group, false), GroupLink: "none", Status: "unknown", VersionRequest: "unknown",
			RequiresInstalledGenerationMapping: r.trash != 1, RequiresBrowserDataCompatibilityReview: true,
			Disposition: MetadataCandidate, Issues: []IssueCode{FamilyDataUnverified, OtherFieldsArchived}}
		if r.number.Valid {
			n := r.number.Int64
			v.LegacyNumber = &n
		}
		block := func(code IssueCode) { v.Issues = addIssue(v.Issues, code); v.Disposition = Blocked }
		if v.LegacyID == "" {
			block(InvalidID)
		}
		if v.Name == "" {
			block(InvalidName)
		}
		if r.quarantine {
			block(Quarantined)
		}
		switch r.trash {
		case 0:
			v.Status = "active"
		case 1:
			v.Status = "recycled"
		default:
			block(UnknownTrash)
		}
		if r.groupKind != 0 {
			if r.groupKind != 1 || v.LegacyGroupID == "" {
				v.GroupLink = "invalid"
				block(InvalidGroupLink)
			} else if g, ok := groups[v.LegacyGroupID]; !ok {
				v.GroupLink = "dangling"
				block(DanglingGroup)
			} else if g != MetadataCandidate {
				v.GroupLink = "blocked"
				block(BlockedGroup)
			} else {
				v.GroupLink = "linked"
			}
		}
		probe, e := probePayload(ctx, db, "profiles", r.row)
		if e != nil {
			return e
		}
		v.Payload = probe.kind
		if issue := payloadIssue(probe); issue != "" {
			block(issue)
		} else {
			// A profile's plain payload must agree with the denormalized
			// row identity, name, group and active/recycle metadata.
			identityMatches := safeLegacyID(probe.id, false) == v.LegacyID && v.LegacyID != ""
			if !identityMatches {
				block(IdentityMismatch)
			}
			if safeLegacyName(probe.name) != v.Name || v.Name == "" {
				block(NameMismatch)
			}
			if !matchGroup(r, v.LegacyGroupID, probe) {
				block(GroupMismatch)
			}
			if !matchTrash(r.trash, probe.trashType) {
				block(TrashMismatch)
			}
			if identityMatches {
				switch {
				case probe.family.Valid && (probe.family.String == "chromium" || probe.family.String == "firefox"):
					v.FamilyHint = probe.family.String
				case probe.familyType == "missing" || probe.familyType == "null" || (probe.family.Valid && probe.family.String == ""):
					block(FamilyUnspecified)
				default:
					block(FamilyUnsupported)
				}
				switch {
				case probe.versionType == "missing" || probe.versionType == "null" || (probe.version.Valid && probe.version.String == ""):
					v.VersionRequest = "unspecified"
					v.Issues = addIssue(v.Issues, VersionUnspecified)
				case probe.version.Valid && probe.version.String == "latest":
					v.VersionRequest = "latest_unpinned"
					v.Issues = addIssue(v.Issues, VersionLatest)
				case probe.version.Valid && len(probe.version.String) <= 40 && legacyVersionPattern.MatchString(probe.version.String) && !strings.Contains(probe.version.String, ".."):
					v.VersionRequest = "unverified_label"
					v.VersionHint = probe.version.String
					v.Issues = addIssue(v.Issues, VersionUnverified)
				default:
					v.VersionRequest = "unsupported"
					block(VersionUnsupported)
				}
			}
		}
		if r.trash == 1 {
			v.Disposition = ArchiveOnly
			v.Issues = addIssue(v.Issues, RecycledArchived)
		}
		p.Profiles = append(p.Profiles, v)
	}
	return markCollisions(len(p.Profiles), func(i int) string { return p.Profiles[i].LegacyID }, func(i int) {
		v := &p.Profiles[i]
		if v.Disposition != ArchiveOnly {
			v.Disposition = Blocked
		}
		v.Issues = addIssue(v.Issues, CaseCollision)
	})
}

func payloadIssue(p payloadProbe) IssueCode {
	if p.kind == OpaqueSafeStorage || p.kind == OpaqueAES {
		return OpaqueRecord
	}
	if p.kind != PlainJSON {
		return UnusablePayload
	}
	if p.duplicate {
		return DuplicateJSONKeys
	}
	return ""
}
func matchGroup(r rawProfile, id string, p payloadProbe) bool {
	if r.groupKind == 2 || (r.groupKind == 1 && id == "") {
		return false
	}
	if p.groupType == "missing" || p.groupType == "null" || (p.groupType == "text" && p.group.Valid && p.group.String == "") {
		return r.groupKind == 0
	}
	if p.groupType != "text" && p.groupType != "integer" {
		return false
	}
	pid := safeLegacyID(p.group, false)
	return r.groupKind == 1 && pid != "" && pid == id
}
func matchTrash(status int, t string) bool {
	if status == 0 {
		return t == "false" || t == "missing" || t == "null"
	}
	return status == 1 && t == "true"
}

func buildExtensions(ctx context.Context, db readQueries, p *MigrationPlan) error {
	rows, e := db.QueryContext(ctx, "SELECT x.rowid,"+boundedText("x.id", 100)+
		",EXISTS(SELECT 1 FROM main.record_decode_failures f WHERE f.kind='extension' AND f.id=x.id) FROM main.extensions x ORDER BY x.rowid")
	if e != nil {
		return sqlFailure(ctx, ErrSchema)
	}
	raw := make([]rawExtension, 0, int(p.Report.Extensions))
	for rows.Next() {
		var r rawExtension
		if e = rows.Scan(&r.row, &r.id, &r.quarantine); e != nil {
			rows.Close()
			return ErrSchema
		}
		raw = append(raw, r)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return sqlFailure(ctx, ErrSchema)
	}
	p.Extensions = make([]ExtensionPlan, 0, len(raw))
	for _, r := range raw {
		x := ExtensionPlan{SourceRow: rowRef(r.row), LegacyID: safeLegacyID(r.id, true), Disposition: ArchiveOnly, Issues: []IssueCode{ExtensionsArchived}}
		probe, e := probePayload(ctx, db, "extensions", r.row)
		if e != nil {
			return e
		}
		x.Payload = probe.kind
		if x.LegacyID == "" {
			x.Issues = addIssue(x.Issues, InvalidID)
		}
		if r.quarantine {
			x.Issues = addIssue(x.Issues, Quarantined)
		}
		if issue := payloadIssue(probe); issue != "" {
			x.Issues = addIssue(x.Issues, issue)
		} else if safeLegacyID(probe.id, true) != x.LegacyID || x.LegacyID == "" {
			x.Issues = addIssue(x.Issues, IdentityMismatch)
		}
		p.Extensions = append(p.Extensions, x)
	}
	return markCollisions(len(p.Extensions), func(i int) string { return p.Extensions[i].LegacyID }, func(i int) { p.Extensions[i].Issues = addIssue(p.Extensions[i].Issues, CaseCollision) })
}
func buildAssignments(ctx context.Context, db readQueries, p *MigrationPlan) error {
	profiles := map[string]bool{}
	for _, v := range p.Profiles {
		if v.LegacyID != "" {
			profiles[v.LegacyID] = true
		}
	}
	exts := map[string]bool{}
	for _, x := range p.Extensions {
		if x.LegacyID != "" {
			exts[x.LegacyID] = true
		}
	}
	rows, e := db.QueryContext(ctx, "SELECT rowid,"+boundedText("profile_id", 64)+","+boundedText("extension_id", 100)+" FROM main.extension_assignments ORDER BY rowid")
	if e != nil {
		return sqlFailure(ctx, ErrSchema)
	}
	p.Assignments = make([]AssignmentPlan, 0, int(p.Report.Assignments))
	seen := map[[2]string]bool{}
	for rows.Next() {
		var row int64
		var pid, xid sql.NullString
		if e = rows.Scan(&row, &pid, &xid); e != nil {
			rows.Close()
			return ErrSchema
		}
		a := AssignmentPlan{SourceRow: rowRef(row), LegacyProfileID: safeLegacyID(pid, false), LegacyExtensionID: safeLegacyID(xid, true), Disposition: ArchiveOnly, Link: "archived_linked", Issues: []IssueCode{ExtensionsArchived}}
		if a.LegacyProfileID == "" || a.LegacyExtensionID == "" {
			a.Link = "invalid"
			a.Issues = addIssue(a.Issues, InvalidAssignment)
		} else {
			pair := [2]string{a.LegacyProfileID, a.LegacyExtensionID}
			if seen[pair] {
				rows.Close()
				return ErrSchema
			}
			seen[pair] = true
			if !profiles[a.LegacyProfileID] {
				a.Link = "dangling"
				a.Issues = addIssue(a.Issues, DanglingProfile)
			}
			if !exts[a.LegacyExtensionID] {
				a.Link = "dangling"
				a.Issues = addIssue(a.Issues, DanglingExtension)
			}
		}
		p.Assignments = append(p.Assignments, a)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return sqlFailure(ctx, ErrSchema)
	}
	return nil
}

func markCollisions(n int, idAt func(int) string, mark func(int)) error {
	exact := map[string]bool{}
	folded := map[string]int{}
	for i := 0; i < n; i++ {
		id := idAt(i)
		if id == "" {
			continue
		}
		if exact[id] {
			return ErrSchema
		}
		exact[id] = true
		folded[strings.ToLower(id)]++
	}
	for i := 0; i < n; i++ {
		id := idAt(i)
		if id != "" && folded[strings.ToLower(id)] > 1 {
			mark(i)
		}
	}
	return nil
}
func summarize(p *MigrationPlan) {
	for _, g := range p.Groups {
		if g.Disposition == MetadataCandidate {
			p.Summary.GroupCandidates++
		} else {
			p.Summary.GroupBlocked++
		}
	}
	for _, v := range p.Profiles {
		switch v.Status {
		case "active":
			p.Summary.ActiveRows++
		case "recycled":
			p.Summary.RecycledRows++
		default:
			p.Summary.UnknownStatusRows++
		}
		switch v.Disposition {
		case MetadataCandidate:
			p.Summary.ProfileCandidates++
		case Blocked:
			p.Summary.ProfileBlocked++
		case ArchiveOnly:
			p.Summary.ProfileArchived++
		}
		if v.Payload == OpaqueSafeStorage || v.Payload == OpaqueAES {
			p.Summary.OpaqueProfiles++
		}
		if v.GroupLink == "dangling" {
			p.Summary.DanglingGroupLinks++
		}
	}
	p.Summary.ArchivedExtensions = int64(len(p.Extensions))
	p.Summary.ArchivedAssignments = int64(len(p.Assignments))
	for _, a := range p.Assignments {
		switch a.Link {
		case "dangling":
			p.Summary.DanglingAssignments++
		case "invalid":
			p.Summary.InvalidAssignments++
		}
	}
}
