class SgcSpawnClearance
{
	static bool BodyClear(vector position, Object actor)
	{
		array<Object> excluded = new array<Object>();
		if (actor)
			excluded.Insert(actor);
		vector center = position + "0 1.05 0";
		return !GetGame().IsBoxCollidingGeometry(center, vector.Zero, "0.95 1.9 0.95", ObjIntersectFire, ObjIntersectGeom, excluded);
	}

	static bool GroundAt(vector request, out vector position)
	{
		float x = request[0];
		float z = request[2];
		if (x <= 0 || z <= 0 || GetGame().SurfaceIsSea(x, z) || GetGame().SurfaceIsPond(x, z) || GetGame().SurfaceIsHole(x, z))
			return false;
		vector normal = GetGame().SurfaceGetNormal(x, z);
		if (normal[1] < 0.90)
			return false;
		position = Vector(x, GetGame().SurfaceY(x, z) + 0.06, z);
		return true;
	}

	static bool PassageClear(vector start, vector end, vector direction, Object actor)
	{
		array<Object> excluded = new array<Object>();
		if (actor)
			excluded.Insert(actor);
		vector center = (start + end) * 0.5;
		center[1] = Math.Max(start[1], end[1]) + 1.0;
		vector size = "0.95 1.5 1.25";
		if (direction[0] != 0)
			size = "1.25 1.5 0.95";
		return !GetGame().IsBoxCollidingGeometry(center, vector.Zero, size, ObjIntersectFire, ObjIntersectGeom, excluded);
	}

	static bool CanExit(vector position, Object actor)
	{
		array<vector> directions = {"1 0 0", "-1 0 0", "0 0 1", "0 0 -1"};
		foreach (vector direction : directions)
		{
			vector nearPoint;
			vector farPoint;
			if (!GroundAt(position + direction * 1.25, nearPoint) || !GroundAt(position + direction * 2.5, farPoint))
				continue;
			if (Math.AbsFloat(nearPoint[1] - position[1]) > 0.45 || Math.AbsFloat(farPoint[1] - nearPoint[1]) > 0.45)
				continue;
			if (BodyClear(nearPoint, actor) && BodyClear(farPoint, actor) && PassageClear(position, nearPoint, direction, actor) && PassageClear(nearPoint, farPoint, direction, actor))
				return true;
		}
		return false;
	}

	static bool Find(vector requested, Object actor, out vector position)
	{
		array<vector> offsets = {"1 0 0", "0.707 0 0.707", "0 0 1", "-0.707 0 0.707", "-1 0 0", "-0.707 0 -0.707", "0 0 -1", "0.707 0 -0.707"};
		if (GroundAt(requested, position) && BodyClear(position, actor) && CanExit(position, actor))
			return true;
		for (float radius = 3.0; radius <= 24.0; radius += 3.0)
		{
			foreach (vector direction : offsets)
			{
				vector candidate = requested + direction * radius;
				if (GroundAt(candidate, position) && BodyClear(position, actor) && CanExit(position, actor))
					return true;
			}
		}
		return false;
	}
}
