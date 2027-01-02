package kernelcfg

// Clone returns a deep copy with no shared slices or pointers, so a caller
// that received a configuration from a store can never mutate stored state
// through it.
func (c Config) Clone() Config {
	n := c
	if c.DisableSpoofing != nil {
		n.DisableSpoofing = append([]string(nil), c.DisableSpoofing...)
	}
	if c.Screen != nil {
		s := *c.Screen
		n.Screen = &s
	}
	return n
}

// CloneConfig returns a deep copy of a pointer configuration, or nil.
func CloneConfig(c *Config) *Config {
	if c == nil {
		return nil
	}
	n := c.Clone()
	return &n
}

// SameIdentity reports whether two configurations describe the same identity.
// It is used to make a no-op edit return the unchanged record without
// consuming a revision.
func (c Config) SameIdentity(o Config) bool {
	if c.Schema != o.Schema || c.Family != o.Family || c.Seed != o.Seed || c.Platform != o.Platform || c.PlatformVersion != o.PlatformVersion ||
		c.Brand != o.Brand || c.BrandVersion != o.BrandVersion || c.UserAgent != o.UserAgent || c.HardwareConcurrency != o.HardwareConcurrency || c.Language != o.Language ||
		c.Timezone != o.Timezone || c.WebRTC != o.WebRTC || len(c.DisableSpoofing) != len(o.DisableSpoofing) {
		return false
	}
	for i := range c.DisableSpoofing {
		if c.DisableSpoofing[i] != o.DisableSpoofing[i] {
			return false
		}
	}
	if (c.Screen == nil) != (o.Screen == nil) {
		return false
	}
	return c.Screen == nil || *c.Screen == *o.Screen
}

// SameIdentityPtr compares two optional configurations.
func SameIdentityPtr(a, b *Config) bool {
	if (a == nil) != (b == nil) {
		return false
	}
	return a == nil || a.SameIdentity(*b)
}
